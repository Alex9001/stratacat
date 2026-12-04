package control

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"brandbrowser/tools/vpn-bridge/internal/openvpn"
	"brandbrowser/tools/vpn-bridge/internal/wireguard"
)

var (
	ErrNotFound       = errors.New("tunnel not found")
	ErrInvalidRequest = errors.New("invalid tunnel request")
)

type ManagerConfig struct {
	WorkDir               string
	WireproxyPath         string
	OpenVPNPath           string
	IPPath                string
	OpenVPNAllowDangerous []string
}

type managedTunnel struct {
	info       Tunnel
	request    StartTunnelRequest
	wireproxy  *wireguard.Supervisor
	openvpnSup *openvpn.Supervisor
}

// Manager is the local tunnel controller used by the sidecar. Runtime state
// is memory-only; generated secret-bearing configs are written beneath
// WorkDir using 0600 permissions.
type Manager struct {
	cfg ManagerConfig

	mu      sync.Mutex
	tunnels map[string]*managedTunnel
	closed  bool
}

func NewManager(cfg ManagerConfig) (*Manager, error) {
	if cfg.WorkDir == "" {
		return nil, errors.New("manager work directory is empty")
	}
	path, err := filepath.Abs(cfg.WorkDir)
	if err != nil {
		return nil, errors.New("resolve manager work directory")
	}
	cfg.WorkDir = path
	if err := os.MkdirAll(cfg.WorkDir, 0o700); err != nil {
		return nil, fmt.Errorf("create manager work directory: %w", err)
	}
	if err := os.Chmod(cfg.WorkDir, 0o700); err != nil {
		return nil, fmt.Errorf("secure manager work directory: %w", err)
	}
	return &Manager{cfg: cfg, tunnels: make(map[string]*managedTunnel)}, nil
}

func (m *Manager) ValidateTunnel(_ context.Context, req ValidateRequest) error {
	switch normalizeType(req.Type) {
	case "wireguard":
		if _, err := wireguard.Parse([]byte(req.Config)); err != nil {
			return fmt.Errorf("%w: %v", ErrInvalidRequest, err)
		}
		return nil
	case "openvpn":
		if _, err := openvpn.ParseWithOptions([]byte(req.Config), openvpn.ValidateOptions{AllowDangerous: req.AllowDangerous}); err != nil {
			return fmt.Errorf("%w: %v", ErrInvalidRequest, err)
		}
		return nil
	default:
		return fmt.Errorf("%w: unsupported tunnel type", ErrInvalidRequest)
	}
}

func (m *Manager) StartTunnel(ctx context.Context, req StartTunnelRequest) (Tunnel, error) {
	req.Type = normalizeType(req.Type)
	if err := validateStartRequest(req); err != nil {
		return Tunnel{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return Tunnel{}, errors.New("tunnel manager is closed")
	}
	if _, exists := m.tunnels[req.ID]; exists {
		return Tunnel{}, fmt.Errorf("%w: tunnel ID already exists", ErrInvalidRequest)
	}
	return m.startLocked(ctx, req, time.Now())
}

func (m *Manager) RestartTunnel(ctx context.Context, id string) (Tunnel, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return Tunnel{}, errors.New("tunnel manager is closed")
	}
	managed, ok := m.tunnels[id]
	if !ok {
		return Tunnel{}, ErrNotFound
	}
	req := managed.request
	createdAt := managed.info.CreatedAt
	if err := m.stopManagedLocked(ctx, managed); err != nil {
		return Tunnel{}, err
	}
	return m.startLocked(ctx, req, createdAt)
}

func (m *Manager) StopTunnel(ctx context.Context, id string) (Tunnel, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	managed, ok := m.tunnels[id]
	if !ok {
		return Tunnel{}, ErrNotFound
	}
	if err := m.stopManagedLocked(ctx, managed); err != nil {
		return Tunnel{}, err
	}
	return redactIfStopped(managed.info), nil
}

func (m *Manager) Close(ctx context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.closed = true
	var errs []error
	for _, managed := range m.tunnels {
		if err := m.stopManagedLocked(ctx, managed); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (m *Manager) TunnelStatus(_ context.Context, id string) (Tunnel, error) {
	m.mu.Lock()
	managed, ok := m.tunnels[id]
	if ok {
		m.refreshLocked(managed)
		info := managed.info
		m.mu.Unlock()
		return redactIfStopped(info), nil
	}
	m.mu.Unlock()
	return Tunnel{}, ErrNotFound
}

func (m *Manager) ListTunnels(_ context.Context) []Tunnel {
	m.mu.Lock()
	out := make([]Tunnel, 0, len(m.tunnels))
	for _, managed := range m.tunnels {
		m.refreshLocked(managed)
		out = append(out, redactIfStopped(managed.info))
	}
	m.mu.Unlock()
	return out
}

func (m *Manager) startLocked(ctx context.Context, req StartTunnelRequest, createdAt time.Time) (Tunnel, error) {
	managed := &managedTunnel{request: req}
	managed.info = Tunnel{
		ID:        req.ID,
		Type:      req.Type,
		State:     "starting",
		CreatedAt: createdAt,
		UpdatedAt: time.Now(),
	}
	m.tunnels[req.ID] = managed

	var startErr error
	switch req.Type {
	case "wireguard":
		startErr = m.startWireGuardLocked(ctx, req, managed)
	case "openvpn":
		startErr = m.startOpenVPNLocked(ctx, req, managed)
	default:
		startErr = errors.New("unsupported tunnel type")
	}
	if startErr != nil {
		if errors.Is(startErr, ErrInvalidRequest) {
			delete(m.tunnels, req.ID)
			return Tunnel{}, startErr
		}
		managed.info.State = "failed"
		managed.info.Error = startErr.Error()
		managed.info.UpdatedAt = time.Now()
		managed.info.Username = ""
		managed.info.Password = ""
		// Runtime startup failures are represented fail-closed in tunnel status
		// rather than being hidden behind a generic control-plane failure.
		return redactIfStopped(managed.info), nil
	}
	m.refreshLocked(managed)
	return redactIfStopped(managed.info), nil
}

func (m *Manager) startWireGuardLocked(ctx context.Context, req StartTunnelRequest, managed *managedTunnel) error {
	cfg, err := wireguard.Parse([]byte(req.Config))
	if err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidRequest, err)
	}
	binary, err := wireguard.FindBinary(m.cfg.WireproxyPath)
	if err != nil {
		return err
	}
	generated, err := wireguard.Generate(cfg, wireguard.GenerateOptions{})
	if err != nil {
		return err
	}
	path := filepath.Join(m.cfg.WorkDir, req.ID+".wireproxy.conf")
	if err := wireguard.WriteFile(path, generated); err != nil {
		return err
	}
	supervisor := wireguard.NewSupervisor(binary, path)
	managed.wireproxy = supervisor
	managed.info.Endpoint = generated.BindAddress
	managed.info.Username = generated.Username
	managed.info.Password = generated.Password
	return supervisor.Start(ctx)
}

func (m *Manager) startOpenVPNLocked(ctx context.Context, req StartTunnelRequest, managed *managedTunnel) error {
	for _, directive := range req.AllowDangerous {
		if !slices.Contains(m.cfg.OpenVPNAllowDangerous, directive) {
			return fmt.Errorf("%w: requested OpenVPN directive is outside the sidecar allowlist", ErrInvalidRequest)
		}
	}
	cfg, err := openvpn.ParseWithOptions([]byte(req.Config), openvpn.ValidateOptions{AllowDangerous: req.AllowDangerous})
	if err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidRequest, err)
	}
	path := filepath.Join(m.cfg.WorkDir, req.ID+".ovpn")
	var entropy [42]byte
	if _, err := rand.Read(entropy[:]); err != nil {
		return errors.New("failed generating OpenVPN SOCKS settings")
	}
	proxyConfig := openvpn.ProxyConfig{
		Device:   fmt.Sprintf("tun%x", entropy[:6]),
		DNS:      "1.1.1.1",
		Username: base64.RawURLEncoding.EncodeToString(entropy[6:20]),
		Password: base64.RawURLEncoding.EncodeToString(entropy[20:]),
	}
	dnsSet := false
	deviceType := ""
	useProfileScriptSecurity := false
	for _, directive := range cfg.Directives {
		switch directive.Name {
		case "dev":
			proxyConfig.Device = directive.Args[0][:3] + proxyConfig.Device[3:]
		case "dev-type":
			deviceType = directive.Args[0]
		case "script-security":
			useProfileScriptSecurity = true
		case "dhcp-option":
			if !dnsSet && len(directive.Args) == 2 && directive.Args[0] == "DNS" {
				if ip, err := netip.ParseAddr(directive.Args[1]); err == nil && ip.Zone() == "" {
					proxyConfig.DNS = ip.String()
					dnsSet = true
				}
			}
		}
	}
	if deviceType != "" {
		proxyConfig.Device = deviceType + proxyConfig.Device[3:]
	}
	if req.Namespace == "" && req.HostInterface != "" {
		req.Namespace = fmt.Sprintf("bbvpn-%x", entropy[:6])
	}
	plan, err := openvpn.BuildNetnsPlan(path, openvpn.NetnsOptions{
		Namespace:                req.Namespace,
		HostInterface:            req.HostInterface,
		IPBinary:                 m.cfg.IPPath,
		OpenVPNBinary:            m.cfg.OpenVPNPath,
		Device:                   proxyConfig.Device,
		UseProfileScriptSecurity: useProfileScriptSecurity,
	})
	if err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidRequest, err)
	}
	supervisor, err := openvpn.NewSupervisor(plan, openvpn.SupervisorOptions{
		StartProxy: func(runCtx context.Context) (func() error, error) {
			executable, err := os.Executable()
			if err != nil {
				return nil, errors.New("failed locating VPN bridge executable")
			}
			listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
			if err != nil {
				return nil, errors.New("failed opening OpenVPN SOCKS listener")
			}
			defer listener.Close()
			wait, err := openvpn.StartProxy(runCtx, plan, executable, listener, proxyConfig)
			if err == nil {
				managed.info.Endpoint = listener.Addr().String()
				managed.info.Username = proxyConfig.Username
				managed.info.Password = proxyConfig.Password
			}
			return wait, err
		},
	})
	if err != nil {
		return err
	}
	managed.openvpnSup = supervisor
	if err := openvpn.WriteSanitized(path, cfg); err != nil {
		managed.openvpnSup = nil
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	return supervisor.Start(ctx)
}

func (m *Manager) stopManagedLocked(ctx context.Context, managed *managedTunnel) error {
	if managed.wireproxy != nil {
		if err := managed.wireproxy.Stop(ctx); err != nil {
			return err
		}
	}
	if managed.openvpnSup != nil {
		if err := managed.openvpnSup.Stop(ctx); err != nil {
			return err
		}
	}
	m.refreshLocked(managed)
	if managed.info.State != "failed" {
		managed.info.State = "stopped"
		managed.info.Error = ""
	}
	managed.info.Username = ""
	managed.info.Password = ""
	managed.info.UpdatedAt = time.Now()
	return nil
}

func (m *Manager) refreshLocked(managed *managedTunnel) {
	if managed.wireproxy != nil {
		status := managed.wireproxy.Status()
		managed.info.State = status.State
		managed.info.Error = status.LastError
		managed.info.StartedAt = status.StartedAt
	}
	if managed.openvpnSup != nil {
		status := managed.openvpnSup.Status()
		managed.info.State = status.State
		managed.info.Error = status.LastError
		managed.info.StartedAt = status.StartedAt
	}
	managed.info.UpdatedAt = time.Now()
}

func redactIfStopped(tunnel Tunnel) Tunnel {
	if tunnel.State != "running" {
		tunnel.Endpoint = ""
		tunnel.Username = ""
		tunnel.Password = ""
	}
	return tunnel
}

func normalizeType(value string) string {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "wg", "wireproxy":
		return "wireguard"
	case "ovpn":
		return "openvpn"
	default:
		return strings.ToLower(strings.TrimSpace(value))
	}
}

func validateStartRequest(req StartTunnelRequest) error {
	if !validTunnelID(req.ID) {
		return fmt.Errorf("%w: tunnel ID is invalid", ErrInvalidRequest)
	}
	if req.Type != "wireguard" && req.Type != "openvpn" {
		return fmt.Errorf("%w: unsupported tunnel type", ErrInvalidRequest)
	}
	if strings.TrimSpace(req.Config) == "" {
		return fmt.Errorf("%w: tunnel config is empty", ErrInvalidRequest)
	}
	return nil
}

func validTunnelID(id string) bool {
	if id == "" || len(id) > 64 || reservedTunnelID(id) {
		return false
	}
	for i, r := range id {
		valid := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.'
		if !valid || (i == 0 && (r == '-' || r == '_' || r == '.')) {
			return false
		}
	}
	return true
}

func reservedTunnelID(id string) bool {
	switch strings.ToLower(id) {
	case "start", "stop", "status", "restart", "validate", "health":
		return true
	default:
		return false
	}
}
