package control

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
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
Endpoint = vpn.example.com:51820
AllowedIPs = 0.0.0.0/0
`
}

func validOpenVPNForManager() string {
	return `client
dev tun
proto udp
remote vpn.example.com 1194
ca ca.crt
cert client.crt
key client.key
`
}

func TestManagerValidateTunnel(t *testing.T) {
	manager, err := NewManager(ManagerConfig{WorkDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.ValidateTunnel(context.Background(), ValidateRequest{Type: "wireguard", Config: validWireGuardForManager()}); err != nil {
		t.Fatalf("wireguard validation failed: %v", err)
	}
	if err := manager.ValidateTunnel(context.Background(), ValidateRequest{Type: "openvpn", Config: validOpenVPNForManager()}); err != nil {
		t.Fatalf("openvpn validation failed: %v", err)
	}
	if err := manager.ValidateTunnel(context.Background(), ValidateRequest{Type: "openvpn", Config: validOpenVPNForManager() + "up /bin/sh\n"}); err == nil {
		t.Fatal("dangerous openvpn config validated successfully")
	}
	if err := manager.ValidateTunnel(context.Background(), ValidateRequest{Type: "openvpn", Config: validOpenVPNForManager() + "up /bin/sh\n", AllowDangerous: []string{"up"}}); err != nil {
		t.Fatalf("explicitly allowlisted openvpn directive rejected: %v", err)
	}
}

func TestManagerRejectsInvalidIDsAndDoesNotLeakSecrets(t *testing.T) {
	manager, err := NewManager(ManagerConfig{WorkDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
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

func TestManagerWireGuardRuntimeFailureIsFailClosed(t *testing.T) {
	workdir := t.TempDir()
	missingBinary := filepath.Join(t.TempDir(), "missing-wireproxy")
	manager, err := NewManager(ManagerConfig{WorkDir: workdir, WireproxyPath: missingBinary})
	if err != nil {
		t.Fatal(err)
	}
	tunnel, err := manager.StartTunnel(context.Background(), StartTunnelRequest{ID: "wg1", Type: "wireguard", Config: validWireGuardForManager()})
	if err != nil {
		t.Fatalf("runtime startup failure should be represented in status, got error %v", err)
	}
	if tunnel.State != "failed" || tunnel.Username != "" || tunnel.Password != "" {
		t.Fatalf("unexpected failed tunnel state/credential redaction: %+v", tunnel)
	}
	status, err := manager.TunnelStatus(context.Background(), "wg1")
	if err != nil {
		t.Fatal(err)
	}
	if status.State != "failed" || status.Error != "wireproxy binary is unavailable" || status.Endpoint != "" {
		t.Fatalf("unexpected persisted status: %+v", status)
	}
	list := manager.ListTunnels(context.Background())
	if len(list) != 1 || list[0].Password != "" || list[0].Username != "" {
		t.Fatalf("list exposed credentials or wrong tunnels: %+v", list)
	}
	if _, err := os.Stat(filepath.Join(workdir, "wg1.wireproxy.conf")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed preflight should precede writing the generated config, got %v", err)
	}
}

func TestManagerDuplicateAndMissingTunnel(t *testing.T) {
	manager, err := NewManager(ManagerConfig{WorkDir: t.TempDir(), WireproxyPath: filepath.Join(t.TempDir(), "missing")})
	if err != nil {
		t.Fatal(err)
	}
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
	_, err = manager.StartTunnel(context.Background(), StartTunnelRequest{
		ID: "vpn", Type: "openvpn", Config: validOpenVPNForManager() + "up /usr/local/bin/trusted-up\n",
		AllowDangerous: []string{"up"},
	})
	if !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("start request outside the operator allowlist = %v", err)
	}
}

func TestManagerWorkDirPermissions(t *testing.T) {
	root := t.TempDir()
	workdir := filepath.Join(root, "state")
	if _, err := NewManager(ManagerConfig{WorkDir: workdir}); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(workdir)
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode().Perm() != 0o700 {
		t.Fatalf("workdir mode = %o, want 700", st.Mode().Perm())
	}
}
