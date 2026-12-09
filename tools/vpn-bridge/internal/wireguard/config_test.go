package wireguard

import (
	"encoding/base64"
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

func TestFullTunnelRoutesAndKeepalive(t *testing.T) {
	for _, tt := range []struct {
		address, routes string
		ok              bool
	}{
		{"10.0.0.2/32", "10.0.0.0/8", false},
		{"10.0.0.2/32", "0.0.0.0/1, 128.0.0.0/1", true},
		{"fd00::2/128", "::/1", false},
		{"fd00::2/128", "::/1, 8000::/1", true},
		{"10.0.0.2/32, fd00::2/128", "::/0", false},
	} {
		profile := strings.NewReplacer("10.20.30.2/32", tt.address, "0.0.0.0/0, ::/0", tt.routes).Replace(validConfigText())
		_, err := Parse([]byte(profile))
		if (err == nil) != tt.ok || err != nil && !strings.Contains(err.Error(), "split tunneling") {
			t.Errorf("%s / %s: %v", tt.address, tt.routes, err)
		}
	}
	for _, v := range []string{"", "PersistentKeepalive = 0", "PersistentKeepalive = 60", "PersistentKeepalive = 7"} {
		c, err := Parse([]byte(strings.Replace(validConfigText(), "PersistentKeepalive = 25", v, 1)))
		if err != nil {
			t.Fatal(err)
		}
		want := 25
		if v == "PersistentKeepalive = 7" {
			want = 7
		}
		if !c.Peer.HasKeepalive || c.Peer.PersistentKeepalive != want {
			t.Fatalf("keepalive %q: %d", v, c.Peer.PersistentKeepalive)
		}
		uapi := c.FormatUAPI()
		if !strings.Contains(uapi, "private_key=0102030405060708090a") || !strings.Contains(uapi, "preshared_key=6162636465") {
			t.Fatal("UAPI key encoding")
		}
	}
}

func TestDNSRestrictions(t *testing.T) {
	for _, ip := range []string{"::1", "0.2.3.4", "::", "127.10.2.1", "::ffff:127.0.0.1", "fe80::a", "169.254.52.1", "ff02::1", "fd00::1%tun0"} {
		if _, err := Parse([]byte(strings.Replace(validConfigText(), "10.20.30.1", ip, 1))); err == nil {
			t.Errorf("accepted DNS %s", ip)
		}
	}
	for _, ip := range []string{"10.64.0.1", "172.16.0.1", "100.64.0.1"} {
		if _, err := Parse([]byte(strings.Replace(validConfigText(), "10.20.30.1", ip, 1))); err != nil {
			t.Errorf("DNS %s: %v", ip, err)
		}
	}
}

func TestDNSRequiresEnabledAddressFamily(t *testing.T) {
	for _, tc := range []struct{ addr, dns string }{
		{"10.0.0.2/32", "2606:4700:4700::1111"},
		{"fd00::2/128", "1.1.1.1"},
	} {
		config := strings.NewReplacer("10.20.30.2/32", tc.addr, "10.20.30.1, 2606:4700:4700::1111", tc.dns).Replace(validConfigText())
		if _, err := Parse([]byte(config)); err == nil {
			t.Errorf("accepted %s with DNS %s", tc.addr, tc.dns)
		}
	}
}
