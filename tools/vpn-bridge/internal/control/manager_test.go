package control

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"brandbrowser/tools/vpn-bridge/internal/openvpn"
)

func managerTestKey(seed byte) string {
	buf := make([]byte, 32)
	for i := range buf {
		buf[i] = seed + byte(i)
	}
	return base64.StdEncoding.EncodeToString(buf)
}

func validWireGuardForManager() string {
	return `[Interface]
PrivateKey = ` + managerTestKey(1) + `
Address = 10.0.0.2/32
DNS = 1.1.1.1

[Peer]
PublicKey = ` + managerTestKey(65) + `
Endpoint = 127.0.0.1:51820
AllowedIPs = 0.0.0.0/0
`
}

func validOpenVPNForManager() string {
	return `client
dev tun
proto udp
remote vpn.example.com 1194
<ca>
ca-data
</ca>
<cert>
cert-data
</cert>
<key>
key-data
</key>
`
}

func TestManagerValidateTunnel(t *testing.T) {
	manager, err := NewManager(ManagerConfig{WorkDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = manager.Close(context.Background()) })
	if err := manager.ValidateTunnel(context.Background(), ValidateRequest{Type: "wireguard", Config: validWireGuardForManager()}); err != nil {
		t.Fatalf("wireguard validation failed: %v", err)
	}
	if err := manager.ValidateTunnel(context.Background(), ValidateRequest{Type: "openvpn", Config: validOpenVPNForManager()}); err != nil {
		t.Fatalf("openvpn validation failed: %v", err)
	}
	if err := manager.ValidateTunnel(context.Background(), ValidateRequest{Type: "openvpn", Config: validOpenVPNForManager() + "up /bin/sh\n"}); err == nil {
		t.Fatal("dangerous openvpn config validated successfully")
	}
	if err := manager.ValidateTunnel(context.Background(), ValidateRequest{Type: "openvpn", Config: validOpenVPNForManager() + "up /bin/sh\n", AllowDangerous: []string{"up"}}); !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("validation bypassed operator allowlist: %v", err)
	}
}

func TestManagerRejectsInvalidIDsAndDoesNotLeakSecrets(t *testing.T) {
	manager, err := NewManager(ManagerConfig{WorkDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = manager.Close(context.Background()) })
	for _, id := range []string{"", "../x", "bad id", "-hidden", "start", "stop", "status", "restart", "validate", "health", "StArT", "STOP", "Status", "RESTART", "Validate", "Health"} {
		_, err := manager.StartTunnel(context.Background(), StartTunnelRequest{ID: id, Type: "wireguard", Config: validWireGuardForManager()})
		if !errors.Is(err, ErrInvalidRequest) {
			t.Fatalf("StartTunnel id %q error = %v, want invalid request", id, err)
		}
	}

	badConfig := strings.Replace(validWireGuardForManager(), "Address = 10.0.0.2/32", "Address = invalid", 1)
	_, err = manager.StartTunnel(context.Background(), StartTunnelRequest{ID: "badcfg", Type: "wireguard", Config: badConfig})
	if !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("bad config error = %v, want invalid request", err)
	}
	if strings.Contains(err.Error(), managerTestKey(1)) {
		t.Fatal("validation error leaked private key")
	}
	if _, err := manager.TunnelStatus(context.Background(), "badcfg"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("invalid config retained tunnel, status error = %v", err)
	}
}

func TestManagerWireGuardUsesMemoryOnly(t *testing.T) {
	dir := t.TempDir()
	m, err := NewManager(ManagerConfig{WorkDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close(context.Background())
	info, err := m.StartTunnel(context.Background(), StartTunnelRequest{ID: "wg", Type: "wireguard", Config: validWireGuardForManager()})
	if err != nil || info.State != "starting" || info.ReasonCode != "handshaking" || info.Endpoint != "" || info.Password != "" {
		t.Fatalf("starting tunnel: %+v, %v", info, err)
	}
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 0 {
		t.Fatalf("unexpected runtime files: %v %v", files, err)
	}
}

func TestManagerDuplicateAndMissingTunnel(t *testing.T) {
	manager, err := NewManager(ManagerConfig{WorkDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer manager.Close(context.Background())
	req := StartTunnelRequest{ID: "wg1", Type: "wireguard", Config: validWireGuardForManager()}
	if _, err := manager.StartTunnel(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.StartTunnel(context.Background(), req); !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("duplicate error = %v, want invalid request", err)
	}
	if _, err := manager.StopTunnel(context.Background(), "missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing stop error = %v, want not found", err)
	}
}

func TestManagerOpenVPNStartupRequiresOperatorAllowlist(t *testing.T) {
	manager, err := NewManager(ManagerConfig{WorkDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = manager.Close(context.Background()) })
	_, err = manager.StartTunnel(context.Background(), StartTunnelRequest{
		ID: "vpn", Type: "openvpn", Config: validOpenVPNForManager() + "up /usr/local/bin/trusted-up\n",
		AllowDangerous: []string{"up"},
	})
	if !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("start request outside the operator allowlist = %v", err)
	}
}

func TestManagerOpenVPNRejectsOwnedNamespace(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("OpenVPN namespaces require Linux")
	}
	for _, namespace := range []string{"shared", ""} {
		name := namespace
		if name == "" {
			name = "default"
		}
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			dir := t.TempDir()
			m, err := NewManager(ManagerConfig{WorkDir: dir, OpenVPNPath: filepath.Join(dir, "absent")})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = m.Close(ctx) })
			req := StartTunnelRequest{ID: "vpn.1", Type: "openvpn", Config: validOpenVPNForManager(), Namespace: namespace}
			owned := namespace
			if owned == "" {
				owned = openvpn.DefaultNamespace(req.ID)
			}
			sup, err := openvpn.NewSupervisor(&openvpn.LaunchPlan{Namespace: owned}, openvpn.SupervisorOptions{
				Runner: reconnectRunner{}, SkipPreflight: true,
			})
			if err != nil {
				t.Fatal(err)
			}
			if err := sup.Start(ctx); err != nil {
				t.Fatal(err)
			}
			m.tunnels["owner"] = &managedTunnel{openvpnSup: sup}

			// A conflict must be rejected before preflight, which fails here.
			if _, err := m.StartTunnel(ctx, req); !errors.Is(err, ErrInvalidRequest) {
				t.Fatalf("namespace conflict = %v, want invalid request", err)
			}
			if namespace == "" {
				other := req
				other.ID = "vpn.2"
				info, err := m.StartTunnel(ctx, other)
				if err != nil || info.ReasonCode != "ovpn_privilege_missing" {
					t.Fatalf("distinct default did not reach preflight: %+v, %v", info, err)
				}
			}
			if _, err := m.StopTunnel(ctx, "owner"); err != nil {
				t.Fatal(err)
			}
			info, err := m.StartTunnel(ctx, req)
			if err != nil || info.ReasonCode != "ovpn_privilege_missing" {
				t.Fatalf("released namespace did not reach preflight: %+v, %v", info, err)
			}
			req.ID, req.Namespace = "next", owned
			info, err = m.StartTunnel(ctx, req)
			if err != nil || info.ReasonCode != "ovpn_privilege_missing" {
				t.Fatalf("preflight failure retained namespace: %+v, %v", info, err)
			}
		})
	}
}

type rollbackRetryRunner struct {
	exit           chan struct{}
	cleanupFailure error
}

func (r *rollbackRetryRunner) Run(_ context.Context, _ string, args ...string) error {
	if len(args) >= 2 && args[0] == "netns" && args[1] == "del" {
		err := r.cleanupFailure
		r.cleanupFailure = nil
		return err
	}
	return nil
}

func (r *rollbackRetryRunner) RunOpenVPN(ctx context.Context, _ openvpn.Command, _ func(bool), _ <-chan struct{}) error {
	select {
	case <-r.exit:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func TestManagerOpenVPNRetainsNamespaceAfterFailedRollback(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("OpenVPN namespaces require Linux")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	dir := t.TempDir()
	m, err := NewManager(ManagerConfig{WorkDir: dir, OpenVPNPath: filepath.Join(dir, "absent")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close(context.Background()) })

	req := StartTunnelRequest{ID: "next", Type: "openvpn", Config: validOpenVPNForManager(), Namespace: "shared"}
	plan, err := openvpn.BuildNetnsPlan(filepath.Join(dir, "owner.ovpn"), openvpn.NetnsOptions{
		Namespace: req.Namespace, HostInterface: "eth0",
	})
	if err != nil {
		t.Fatal(err)
	}
	cleanupFailure := errors.New("injected namespace deletion failure")
	runner := &rollbackRetryRunner{exit: make(chan struct{}), cleanupFailure: cleanupFailure}
	sup, err := openvpn.NewSupervisor(plan, openvpn.SupervisorOptions{Runner: runner, SkipPreflight: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := sup.Start(ctx); err != nil {
		t.Fatal(err)
	}
	m.tunnels["owner"] = &managedTunnel{openvpnSup: sup, info: Tunnel{ID: "owner"}}

	done := sup.Done()
	close(runner.exit)
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	status, err := m.TunnelStatus(ctx, "owner")
	if err != nil || status.State != "failed" || !strings.Contains(status.Error, cleanupFailure.Error()) {
		t.Fatalf("owner after exit = %+v, %v; want failed rollback", status, err)
	}
	if _, err := m.StartTunnel(ctx, req); !errors.Is(err, ErrInvalidRequest) || !strings.Contains(err.Error(), "network namespace is already in use") {
		t.Fatalf("namespace conflict after exit = %v, want namespace in use", err)
	}
	if _, err := m.StopTunnel(ctx, "owner"); err != nil {
		t.Fatalf("retrying rollback: %v", err)
	}
	// The same request can now reserve the namespace and reach preflight.
	info, err := m.StartTunnel(ctx, req)
	if err != nil || info.ReasonCode != "ovpn_privilege_missing" {
		t.Fatalf("released namespace did not reach preflight: %+v, %v", info, err)
	}
}

func TestManagerWorkDirPermissions(t *testing.T) {
	root := t.TempDir()
	workdir := filepath.Join(root, "state")
	manager, err := NewManager(ManagerConfig{WorkDir: workdir})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = manager.Close(context.Background()) })
	st, err := os.Stat(workdir)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && st.Mode().Perm() != 0o700 {
		t.Fatalf("workdir mode = %o, want 700", st.Mode().Perm())
	}
}

func TestManagerRejectsSymlinkWorkDir(t *testing.T) {
	target := t.TempDir()
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(target, link); err != nil {
		t.Skip(err)
	}
	if _, err := NewManager(ManagerConfig{WorkDir: link}); err == nil {
		t.Fatal("accepted symlink work directory")
	}
}

func TestRejectUnsafeSocketParent(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("UNIX control socket POSIX mode checks are Unix-only")
	}
	dir := t.TempDir()
	if err := os.Chmod(dir, 0777); err != nil {
		t.Fatal(err)
	}
	if _, err := listenUnix0600(filepath.Join(dir, "sock")); err == nil || !strings.Contains(err.Error(), "unsafe control directory") {
		t.Fatalf("unsafe parent: %v", err)
	}
}

func TestDeleteAndClosePurgeRuntimeAndRestartState(t *testing.T) {
	dir := t.TempDir()
	manager, err := NewManager(ManagerConfig{WorkDir: dir, OpenVPNPath: filepath.Join(dir, "absent")})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	wantReason := "ovpn_privilege_missing"
	if runtime.GOOS != "linux" {
		wantReason = "ovpn_unsupported_platform"
	}
	for _, id := range []string{"retired", "shutdown"} {
		info, err := manager.StartTunnel(ctx, StartTunnelRequest{ID: id, Type: "openvpn", Config: validOpenVPNForManager()})
		if err != nil || info.State != "failed" || info.ReasonCode != wantReason || !info.Permanent || info.Endpoint != "" {
			t.Fatalf("preflight status: %+v, %v", info, err)
		}
		path := filepath.Join(dir, id+".ovpn")
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("failed start retained runtime file: %v", err)
		}
		// Retain a runtime file as a successfully launched tunnel would.
		if err := os.WriteFile(path, []byte("runtime"), 0600); err != nil {
			t.Fatal(err)
		}
		manager.tunnels[id].runtimeFile = path
	}
	orphan := filepath.Join(dir, "orphan.ovpn")
	if err := os.WriteFile(orphan, []byte("runtime"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := manager.DeleteTunnel(ctx, "orphan"); err != nil {
		t.Fatal(err)
	}
	if err := manager.DeleteTunnel(ctx, "retired"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.RestartTunnel(ctx, "retired"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("restart after deletion: %v", err)
	}
	if err := manager.Close(ctx); err != nil {
		t.Fatal(err)
	}
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 0 {
		t.Fatalf("runtime files after shutdown: %v, %v", files, err)
	}
}

type reconnectRunner struct{}

func (reconnectRunner) Run(context.Context, string, ...string) error { return nil }
func (reconnectRunner) RunOpenVPN(ctx context.Context, _ openvpn.Command, state func(bool), reconnect <-chan struct{}) error {
	select {
	case <-reconnect:
		state(false)
		state(true)
	case <-ctx.Done():
		return ctx.Err()
	}
	<-ctx.Done()
	return ctx.Err()
}

func TestManagerReverifyTunnel(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	s, err := openvpn.NewSupervisor(&openvpn.LaunchPlan{}, openvpn.SupervisorOptions{Runner: reconnectRunner{}, SkipPreflight: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer s.Stop(context.Background())
	m := &Manager{tunnels: map[string]*managedTunnel{"vpn": {openvpnSup: s, info: Tunnel{ID: "vpn", Username: "u", Password: "p", Endpoint: "127.0.0.1:1234"}}}}
	if _, err := m.ReverifyTunnel(ctx, "missing"); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	info, err := m.ReverifyTunnel(ctx, "vpn")
	if err != nil || info.State != "running" || info.ReasonCode != "" || info.Endpoint == "" || info.Password != "p" {
		t.Fatal(info, err)
	}
}

func TestManagerValidationReasonCodes(t *testing.T) {
	server, err := NewServer(ServerConfig{Token: testToken}, &Manager{})
	if err != nil {
		t.Fatal(err)
	}
	client := handlerClient{server.http.Handler}
	for _, tc := range []struct{ kind, profile, reason string }{
		{"wireguard", strings.Replace(validWireGuardForManager(), "0.0.0.0/0", "10.0.0.0/8", 1), "split_tunnel_rejected"},
		{"openvpn", validOpenVPNForManager() + "route-nopull\n", "split_tunnel_rejected"},
		{"openvpn", validOpenVPNForManager() + "dhcp-option DNS 1.1.1.1\ndhcp-option dNs 0.1.2.3\n", "config_invalid"},
		{"openvpn", validOpenVPNForManager() + "dhcp-option dns ::1\n", "config_invalid"},
		{"openvpn", validOpenVPNForManager() + "DHCP-OPTION dnS 10.0.0.1\n", ""},
	} {
		status, body := doJSON(t, client, http.MethodPost, "/validate", ValidateRequest{Type: tc.kind, Config: tc.profile}, testToken)
		var result ValidateResponse
		if err := json.Unmarshal(body, &result); err != nil || status != http.StatusOK || result.ReasonCode != tc.reason || result.Valid != (tc.reason == "") {
			t.Fatalf("validate %s: %s (%v)", tc.kind, body, err)
		}
	}
}
