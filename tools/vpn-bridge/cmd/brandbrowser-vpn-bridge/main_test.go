package main

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func cliTestKey(seed byte) string {
	buf := make([]byte, 32)
	for i := range buf {
		buf[i] = seed + byte(i)
	}
	return base64.StdEncoding.EncodeToString(buf)
}

func cliWireGuardConfig() string {
	return `[Interface]
PrivateKey = ` + cliTestKey(1) + `
Address = 10.0.0.2/32
DNS = 1.1.1.1

[Peer]
PublicKey = ` + cliTestKey(65) + `
Endpoint = vpn.example.com:51820
AllowedIPs = 0.0.0.0/0
`
}

func writeTempConfig(t *testing.T, contents string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestCLIVersion(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := run([]string{"version"}, &stdout, &stderr); code != 0 {
		t.Fatalf("exit code = %d, stderr %s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), version) {
		t.Fatalf("version output %q missing %q", stdout.String(), version)
	}
}

func TestCLIValidateWireGuardAndOpenVPN(t *testing.T) {
	wgPath := writeTempConfig(t, cliWireGuardConfig())
	var stdout, stderr bytes.Buffer
	if code := run([]string{"validate", "-type", "wireguard", "-config", wgPath}, &stdout, &stderr); code != 0 {
		t.Fatalf("wireguard validate exit = %d stderr %s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), `"valid":true`) {
		t.Fatalf("unexpected output %q", stdout.String())
	}

	ovpnPath := writeTempConfig(t, "client\ndev tun\nproto udp\nremote vpn.example.com 1194\n<ca>\nca-data\n</ca>\n")
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"validate", "-type", "openvpn", "-config", ovpnPath}, &stdout, &stderr); code != 0 {
		t.Fatalf("openvpn validate exit = %d stderr %s", code, stderr.String())
	}

	dangerousOVPN := writeTempConfig(t, "client\ndev tun\nproto udp\nremote vpn.example.com 1194\n<ca>\nca-data\n</ca>\nup /bin/sh\n")
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"validate", "-type", "openvpn", "-config", dangerousOVPN}, &stdout, &stderr); code == 0 {
		t.Fatal("dangerous openvpn config validated successfully")
	}
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"validate", "-type", "openvpn", "-config", dangerousOVPN, "-allow-dangerous", "up"}, &stdout, &stderr); code != 0 {
		t.Fatalf("allowlisted openvpn validate exit = %d stderr %s", code, stderr.String())
	}

	badPath := writeTempConfig(t, strings.Replace(cliWireGuardConfig(), "Address = 10.0.0.2/32", "PostUp = /bin/sh", 1))
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"validate", "-type", "wireguard", "-config", badPath}, &stdout, &stderr); code == 0 {
		t.Fatal("dangerous config validated successfully")
	}
	if strings.Contains(stderr.String(), cliTestKey(1)) {
		t.Fatal("stderr leaked private key")
	}
}

func TestCLIRejectsUnknownCommandAndMissingArgs(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := run([]string{"nonsense"}, &stdout, &stderr); code == 0 {
		t.Fatal("unknown subcommand succeeded")
	}
	stderr.Reset()
	if code := run([]string{"validate"}, &stdout, &stderr); code == 0 {
		t.Fatal("validate without arguments succeeded")
	}
}

func TestServeControlShutsDownOnParentEOF(t *testing.T) {
	stdin, parent, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer stdin.Close()
	defer parent.Close()
	output, stdout := io.Pipe()
	defer output.Close()
	args := []string{"-parent-eof", "-workdir", t.TempDir(), "-token", "test-parent-eof-token"}
	done := make(chan error, 1)
	go func() {
		err := runServeControl(args, stdin, stdout, io.Discard)
		stdout.CloseWithError(err)
		done <- err
	}()
	line, err := bufio.NewReader(output).ReadString('\n')
	if err != nil {
		t.Fatalf("reading control address: %v", err)
	}
	address, ok := strings.CutPrefix(strings.TrimSpace(line), "control address: ")
	if !ok {
		t.Fatalf("unexpected control output: %q", line)
	}
	conn, err := net.DialTimeout("tcp", address, time.Second)
	if err != nil {
		t.Fatalf("control server unavailable while stdin is open: %v", err)
	}
	conn.Close()
	if err := parent.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("parent EOF shutdown failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("control server did not shut down after parent EOF")
	}
	if conn, err := net.DialTimeout("tcp", address, time.Second); err == nil {
		conn.Close()
		t.Fatal("control listener still accepts connections after shutdown")
	}
}

func TestResolveTokenPrecedenceAndValidation(t *testing.T) {
	tokenPath := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(tokenPath, []byte("file-token-0123456789\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := resolveToken("flag-token", tokenPath); err != nil || got != "flag-token" {
		t.Fatalf("flag precedence got %q err %v", got, err)
	}
	if got, err := resolveToken("", tokenPath); err != nil || got != "file-token-0123456789" {
		t.Fatalf("file token got %q err %v", got, err)
	}
	if _, err := resolveToken("", filepath.Join(t.TempDir(), "missing")); err == nil {
		t.Fatal("missing token file accepted")
	}
}
