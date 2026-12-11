package control

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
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
	OpenVPNPath           string
	IPPath                string
	OpenVPNAllowDangerous []string
}

type managedTunnel struct {
	runtimeFile string
	info        Tunnel
	request     StartTunnelRequest
	wg          *wireguard.Supervisor
	openvpnSup  *openvpn.Supervisor
}

// Manager is the local tunnel controller used by the sidecar. Runtime state
// is memory-only; generated secret-bearing configs are written beneath
// WorkDir using 0600 permissions.
type Manager struct {
	cfg ManagerConfig
	dir *controlDir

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
	dir, err := openDirectory(path, true)
	if err != nil {
		return nil, err
	}
	if err := dir.chmodPrivate(); err != nil {
		dir.file.Close()
		return nil, err
	}
	cfg.WorkDir = dir.path
	return &Manager{dir: dir, cfg: cfg, tunnels: make(map[string]*managedTunnel)}, nil
}

func (m *Manager) ValidateTunnel(_ context.Context, req ValidateRequest) error {
	switch normalizeType(req.Type) {
	case "wireguard":
		if _, err := wireguard.Parse([]byte(req.Config)); err != nil {
			return fmt.Errorf("%w: %w", ErrInvalidRequest, err)
		}
		return nil
	case "openvpn":
		_, err := m.parseOpenVPN(req.Config, req.AllowDangerous)
		return err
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

func (m *Manager) DeleteTunnel(ctx context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return errors.New("tunnel manager is closed")
	}
	if _, ok := m.tunnels[id]; !ok {
		// After a bridge crash the browser can still retire an ID whose
		// restart request was lost but whose runtime file survived.
		if !validTunnelID(id) {
			return ErrInvalidRequest
		}
		socket := filepath.Join(m.cfg.WorkDir, id+".mgmt")
		_, socketErr := os.Lstat(socket)
		if err := removeStaleUnixSocketWithDial(m.dir, socket, net.DialTimeout); err != nil {
			return err
		}
		found := socketErr == nil
		for _, suffix := range []string{".wireproxy.conf", ".ovpn"} {
			err := os.Remove(filepath.Join(m.cfg.WorkDir, id+suffix))
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return err
			}
			found = true
		}
		if !found {
			return ErrNotFound
		}
		return nil
	}
	return m.deleteLocked(ctx, id)
}

func (m *Manager) deleteLocked(ctx context.Context, id string) error {
	managed, ok := m.tunnels[id]
	if !ok {
		return ErrNotFound
	}
	if err := m.stopManagedLocked(ctx, managed); err != nil {
		return err
	}
	delete(m.tunnels, id)
	return nil
}

func (m *Manager) removeRuntimeFile(t *managedTunnel) error {
	if t.runtimeFile == "" {
		return nil
	}
	if err := removeStaleUnixSocketWithDial(m.dir, filepath.Join(m.cfg.WorkDir, t.info.ID+".mgmt"), net.DialTimeout); err != nil {
		return err
	}
	if err := os.Remove(t.runtimeFile); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	t.runtimeFile = ""
	return nil
}

func (m *Manager) Close(ctx context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.closed = true
	var errs []error
	for id := range m.tunnels {
		if err := m.deleteLocked(ctx, id); err != nil {
			errs = append(errs, err)
		}
	}
	if len(m.tunnels) == 0 && m.dir != nil {
		errs = append(errs, m.dir.file.Close())
		m.dir = nil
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
		if err := m.removeRuntimeFile(managed); err != nil {
			return Tunnel{}, errors.Join(startErr, err)
		}
		if errors.Is(startErr, ErrInvalidRequest) {
			delete(m.tunnels, req.ID)
			return Tunnel{}, startErr
		}
		managed.info.Permanent = errors.Is(startErr, openvpn.ErrPrerequisite) ||
			errors.Is(startErr, openvpn.ErrUnsupportedPlatform)
		managed.info.State = "failed"
		managed.info.Error = startErr.Error()
		managed.info.ReasonCode = reasonCode(startErr)
		managed.info.UpdatedAt = time.Now()
		managed.info.Username = ""
		managed.info.Password = ""
		// Runtime startup failures are represented fail-closed in tunnel status
		// rather than being hidden behind a generic control-plane failure.
		return redactIfStopped(managed.info), nil
	}
	if managed.openvpnSup != nil {
		done := managed.openvpnSup.Done()
		go func() {
			if done != nil {
				<-done
			}
			m.mu.Lock()
			defer m.mu.Unlock()
			if m.tunnels[req.ID] == managed {
				if err := m.removeRuntimeFile(managed); err != nil {
					managed.info.Error = "failed removing runtime configuration"
				}
			}
		}()
	}
	m.refreshLocked(managed)
	return redactIfStopped(managed.info), nil
}

func (m *Manager) startWireGuardLocked(ctx context.Context, req StartTunnelRequest, managed *managedTunnel) error {
	cfg, err := wireguard.Parse([]byte(req.Config))
	if err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidRequest, err)
	}
	if _, err = m.dir.check(); err != nil {
		return err
	}
	var entropy [42]byte
	if _, err = rand.Read(entropy[:]); err != nil {
		return errors.New("failed generating SOCKS credentials")
	}
	managed.info.Username = base64.RawURLEncoding.EncodeToString(entropy[:18])
	managed.info.Password = base64.RawURLEncoding.EncodeToString(entropy[18:])
	managed.wg, err = wireguard.Start(ctx, cfg, managed.info.Username, managed.info.Password, wireguard.Options{})
	return err
}

func (m *Manager) parseOpenVPN(config string, allowDangerous []string) (*openvpn.Config, error) {
	for _, directive := range allowDangerous {
		if !slices.Contains(m.cfg.OpenVPNAllowDangerous, directive) {
			return nil, fmt.Errorf("%w: requested OpenVPN directive is outside the sidecar allowlist", ErrInvalidRequest)
		}
	}
	cfg, err := openvpn.ParseWithOptions([]byte(config), openvpn.ValidateOptions{AllowDangerous: allowDangerous})
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidRequest, err)
	}
	return cfg, nil
}

func (m *Manager) startOpenVPNLocked(ctx context.Context, req StartTunnelRequest, managed *managedTunnel) error {
	cfg, err := m.parseOpenVPN(req.Config, req.AllowDangerous)
	if err != nil {
		return err
	}
	if runtime.GOOS != "linux" {
		return openvpn.ErrUnsupportedPlatform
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
				proxyConfig.DNS = directive.Args[1]
				dnsSet = true
			}
		}
	}
	if deviceType != "" {
		proxyConfig.Device = deviceType + proxyConfig.Device[3:]
	}
	if req.Namespace == "" {
		req.Namespace = openvpn.DefaultNamespace(req.ID)
	}
	childPath := filepath.Join(m.dir.realPath, filepath.Base(path))
	opts := openvpn.NetnsOptions{
		Profile:                  cfg,
		Namespace:                req.Namespace,
		HostInterface:            req.HostInterface,
		IPBinary:                 m.cfg.IPPath,
		OpenVPNBinary:            m.cfg.OpenVPNPath,
		Device:                   proxyConfig.Device,
		UseProfileScriptSecurity: useProfileScriptSecurity,
	}
	plan, err := openvpn.BuildNetnsPlan(childPath, opts)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidRequest, err)
	}
	// Start and stop hold m.mu. The supervisor reserves the namespace from
	// launch through rollback, including any cleanup that needs a retry.
	for _, other := range m.tunnels {
		if other.openvpnSup != nil && other.openvpnSup.OwnsNamespace(plan.Namespace) {
			return fmt.Errorf("%w: OpenVPN network namespace is already in use", ErrInvalidRequest)
		}
	}
	pre, err := openvpn.NewSupervisor(plan, openvpn.SupervisorOptions{})
	if err != nil {
		return err
	}
	if err = pre.Preflight(); err != nil {
		return err
	}
	setup, cancelSetup := context.WithTimeout(ctx, 6*time.Second)
	defer cancelSetup()
	opts.Remotes, err = openvpn.PinRemotes(setup, cfg, opts)
	if err != nil {
		return err
	}
	plan, err = openvpn.BuildNetnsPlan(childPath, opts)
	if err != nil {
		return err
	}
	supervisor, err := openvpn.NewSupervisor(plan, openvpn.SupervisorOptions{
		StartProxy: func(runCtx context.Context) (*openvpn.ProxyProcess, error) {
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

	if _, err = m.dir.check(); err != nil {
		return err
	}
	if err = removeStaleUnixSocketWithDial(m.dir, filepath.Join(m.cfg.WorkDir, req.ID+".mgmt"), net.DialTimeout); err != nil {
		return err
	}
	if err := openvpn.WriteManaged(path, cfg); err != nil {
		return err
	}
	managed.runtimeFile = path
	if _, err := m.dir.check(); err != nil {
		return err
	}
	managed.openvpnSup = supervisor
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	return supervisor.Start(ctx)
}

func (m *Manager) stopManagedLocked(ctx context.Context, managed *managedTunnel) error {
	if managed.wg != nil {
		if err := managed.wg.Stop(ctx); err != nil {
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
	return m.removeRuntimeFile(managed)
}

func (m *Manager) refreshLocked(managed *managedTunnel) {
	if managed.wg != nil {
		status := managed.wg.Status()
		managed.info.Endpoint = status.Endpoint
		managed.info.State = status.State
		managed.info.ReasonCode = status.ReasonCode
		managed.info.Error = status.LastError
		managed.info.StartedAt = status.StartedAt
	}
	if managed.openvpnSup != nil {
		status := managed.openvpnSup.Status()
		managed.info.State = status.State
		managed.info.ReasonCode = status.ReasonCode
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
	case "wg":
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

func reasonCode(err error) string {
	switch {
	case errors.Is(err, wireguard.ErrSplitTunnel), errors.Is(err, openvpn.ErrSplitTunnel):
		return "split_tunnel_rejected"
	case errors.Is(err, ErrInvalidRequest):
		return "config_invalid"
	case errors.Is(err, openvpn.ErrUnsupportedPlatform):
		return openvpn.ReasonUnsupportedPlatform
	case errors.Is(err, openvpn.ErrPrerequisite):
		return "ovpn_privilege_missing"
	default:
		return "tunnel_unavailable"
	}
}

func (m *Manager) ReverifyTunnel(ctx context.Context, id string) (Tunnel, error) {
	m.mu.Lock()
	t := m.tunnels[id]
	if t == nil {
		m.mu.Unlock()
		return Tunnel{}, ErrNotFound
	}
	wg, ovpn := t.wg, t.openvpnSup
	m.mu.Unlock()
	var err error
	switch {
	case wg != nil:
		err = wg.Reverify(ctx)
	case ovpn != nil:
		err = ovpn.Reverify(ctx)
	}
	if ctx.Err() != nil {
		return Tunnel{}, ctx.Err()
	}
	info, statusErr := m.TunnelStatus(ctx, id)
	if statusErr != nil {
		return Tunnel{}, statusErr
	}
	if err != nil && info.State == "running" {
		return Tunnel{}, err
	}
	return info, nil
}
