package wireguard

import (
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func testKey(seed byte) string {
	buf := make([]byte, 32)
	for i := range buf {
		buf[i] = seed + byte(i)
	}
	return base64.StdEncoding.EncodeToString(buf)
}

func validConfigText() string {
	return `# test profile
[Interface]
PrivateKey = ` + testKey(1) + `
Address = 10.20.30.2/32
DNS = 10.20.30.1, 2606:4700:4700::1111
MTU = 1420

[Peer]
PublicKey = ` + testKey(65) + `
PresharedKey = ` + testKey(97) + `
Endpoint = vpn.example.com:51820
AllowedIPs = 0.0.0.0/0, ::/0
PersistentKeepalive = 25
`
}

func TestParseValidConfig(t *testing.T) {
	cfg, err := Parse([]byte(validConfigText()))
	if err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	if len(cfg.Interface.Addresses) != 1 || cfg.Interface.Addresses[0].String() != "10.20.30.2/32" {
		t.Fatalf("unexpected addresses: %#v", cfg.Interface.Addresses)
	}
	if len(cfg.Interface.DNS) != 2 {
		t.Fatalf("unexpected DNS servers: %#v", cfg.Interface.DNS)
	}
	if cfg.Interface.MTU != 1420 || !cfg.Interface.HasMTU {
		t.Fatalf("unexpected MTU state: %+v", cfg.Interface)
	}
	if cfg.Peer.Endpoint != "vpn.example.com:51820" || len(cfg.Peer.AllowedIPs) != 2 {
		t.Fatalf("unexpected peer: %+v", cfg.Peer)
	}
	if !cfg.Peer.HasPresharedKey || !cfg.Peer.HasKeepalive {
		t.Fatalf("optional peer fields not retained: %+v", cfg.Peer)
	}
}

func TestParseRejectsUnsafeOrMalformedConfigs(t *testing.T) {
	valid := validConfigText()
	tests := []struct {
		name    string
		mutate  func(string) string
		wantErr string
	}{
		{"missing private key", func(s string) string { return strings.Replace(s, "PrivateKey = "+testKey(1)+"\n", "", 1) }, "private key"},
		{"missing peer public key", func(s string) string { return strings.Replace(s, "PublicKey = "+testKey(65)+"\n", "", 1) }, "public key"},
		{"missing endpoint", func(s string) string { return strings.Replace(s, "Endpoint = vpn.example.com:51820\n", "", 1) }, "endpoint"},
		{"missing allowed ips", func(s string) string { return strings.Replace(s, "AllowedIPs = 0.0.0.0/0, ::/0\n", "", 1) }, "allowed IPs"},
		{"unknown interface directive", func(s string) string {
			return strings.Replace(s, "MTU = 1420", "MTU = 1420\nPostUp = touch /tmp/pwned", 1)
		}, "unsupported directive"},
		{"unknown section", func(s string) string { return s + "\n[Service]\nExecStart = /bin/sh\n" }, "unsupported section"},
		{"invalid key length", func(s string) string { return strings.Replace(s, testKey(1), "c2VjcmV0", 1) }, "invalid length"},
		{"non canonical key", func(s string) string {
			return strings.Replace(s, testKey(1), "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyB=", 1)
		}, "canonical"},
		{"bad mtu", func(s string) string { return strings.Replace(s, "MTU = 1420", "MTU = 80", 1) }, "MTU"},
		{"bad endpoint port", func(s string) string { return strings.Replace(s, "vpn.example.com:51820", "vpn.example.com:70000", 1) }, "port"},
		{"endpoint without port", func(s string) string { return strings.Replace(s, "vpn.example.com:51820", "vpn.example.com", 1) }, "host:port"},
		{"bad allowed ip", func(s string) string { return strings.Replace(s, "0.0.0.0/0", "999.0.0.0/8", 1) }, "IP prefix"},
		{"bad dns", func(s string) string { return strings.Replace(s, "10.20.30.1", "dns.example.com", 1) }, "DNS"},
		{"duplicate directive", func(s string) string { return strings.Replace(s, "MTU = 1420", "MTU = 1420\nMTU = 1380", 1) }, "duplicate"},
		{"directive before section", func(s string) string { return "Address = 10.0.0.2/32\n" + s }, "outside a section"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := Parse([]byte(tt.mutate(valid)))
			if err == nil {
				t.Fatal("Parse unexpectedly succeeded")
			}
			if !strings.Contains(err.Error(), tt.wantErr) {
				t.Fatalf("error %q does not contain %q", err, tt.wantErr)
			}
		})
	}
}

func TestParseRejectsAllZeroKeys(t *testing.T) {
	zero := base64.StdEncoding.EncodeToString(make([]byte, 32))
	input := strings.Replace(validConfigText(), testKey(1), zero, 1)
	if _, err := Parse([]byte(input)); err == nil {
		t.Fatal("all-zero private key was accepted")
	}
	input = strings.Replace(validConfigText(), testKey(65), zero, 1)
	if _, err := Parse([]byte(input)); err == nil {
		t.Fatal("all-zero peer public key was accepted")
	}
}

func TestParseErrorsDoNotLeakKeyMaterial(t *testing.T) {
	secret := testKey(1)
	input := strings.Replace(validConfigText(), "MTU = 1420", "MTU = nope", 1)
	_, err := Parse([]byte(input))
	if err == nil {
		t.Fatal("expected parse error")
	}
	if strings.Contains(err.Error(), secret) {
		t.Fatalf("error leaked private key material: %q", err)
	}
}

func testPort() (int, error) {
	return 49152, nil
}

func TestGenerateWireproxyConfig(t *testing.T) {
	cfg, err := Parse([]byte(validConfigText()))
	if err != nil {
		t.Fatal(err)
	}
	first, err := Generate(cfg, GenerateOptions{AllocatePort: testPort})
	if err != nil {
		t.Fatalf("Generate failed: %v", err)
	}
	second, err := Generate(cfg, GenerateOptions{AllocatePort: testPort})
	if err != nil {
		t.Fatalf("Generate failed: %v", err)
	}
	if first.Port <= 0 || first.Port > 65535 || !strings.HasPrefix(first.BindAddress, "127.0.0.1:") {
		t.Fatalf("invalid loopback endpoint %+v", first)
	}
	if first.Username == "" || first.Password == "" {
		t.Fatal("missing generated credentials")
	}
	if first.Username == second.Username || first.Password == second.Password {
		t.Fatal("credentials were not randomized per session")
	}
	text := string(first.Contents)
	for _, want := range []string{"[Interface]", "[Peer]", "[Socks5]", "DNS = 10.20.30.1, 2606:4700:4700::1111", "Username = " + first.Username, "Password = " + first.Password} {
		if !strings.Contains(text, want) {
			t.Fatalf("generated config missing %q:\n%s", want, text)
		}
	}
	if matched := regexp.MustCompile(`(?m)^BindAddress = 127\.0\.0\.1:[0-9]+$`).MatchString(text); !matched {
		t.Fatalf("generated config does not bind loopback ephemeral port:\n%s", text)
	}
	if strings.Contains(text, "PostUp") || strings.Contains(text, "PreUp") || strings.Contains(text, "PostDown") {
		t.Fatal("generated config contains execution directives")
	}
}

func TestGenerateAddsRemoteDNSWhenAbsent(t *testing.T) {
	input := strings.Replace(validConfigText(), "DNS = 10.20.30.1, 2606:4700:4700::1111\n", "", 1)
	cfg, err := Parse([]byte(input))
	if err != nil {
		t.Fatal(err)
	}
	generated, err := Generate(cfg, GenerateOptions{AllocatePort: testPort})
	if err != nil {
		t.Fatal(err)
	}
	if len(generated.DNS) == 0 || !strings.Contains(string(generated.Contents), "DNS = ") {
		t.Fatal("generated config lacks tunnel DNS")
	}
}

func TestWriteFileUses0600(t *testing.T) {
	cfg, err := Parse([]byte(validConfigText()))
	if err != nil {
		t.Fatal(err)
	}
	generated, err := Generate(cfg, GenerateOptions{AllocatePort: testPort})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "wireproxy.conf")
	if err := WriteFile(path, generated); err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := st.Mode().Perm(); got != 0o600 {
		t.Fatalf("mode = %o, want 600", got)
	}
	contents, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(contents) != string(generated.Contents) {
		t.Fatal("written contents differ from generated config")
	}
}

func TestSupervisorFailsClosedWhenBinaryMissing(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "definitely-not-wireproxy")
	sup := NewSupervisor(missing, filepath.Join(t.TempDir(), "config.conf"), "127.0.0.1:1234")
	if err := sup.Start(context.Background()); err == nil {
		t.Fatal("Start unexpectedly succeeded")
	}
	status := sup.Status()
	if status.State != "failed" || status.LastError == "" {
		t.Fatalf("unexpected status %+v", status)
	}
	if strings.Contains(status.LastError, testKey(1)) {
		t.Fatal("status leaked key material")
	}
}
