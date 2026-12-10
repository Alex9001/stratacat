package openvpn

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func validOpenVPNConfig() string {
	return `# client profile
client
dev tun
proto udp
remote vpn.example.com 1194
resolv-retry infinite
nobind
persist-key
persist-tun
<ca>
ca-data
</ca>
<cert>
cert-data
</cert>
<key>
key-data
</key>
remote-cert-tls server
cipher AES-256-GCM
auth SHA256
verb 3 ; trailing comment
`
}

func TestParseValidOpenVPNConfig(t *testing.T) {
	cfg, err := Parse([]byte(validOpenVPNConfig()))
	if err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	if len(cfg.Directives) == 0 {
		t.Fatal("no directives parsed")
	}
	var remote *Directive
	for i := range cfg.Directives {
		if cfg.Directives[i].Name == "remote" {
			remote = &cfg.Directives[i]
		}
	}
	if remote == nil || len(remote.Args) != 2 || remote.Args[0] != "vpn.example.com" || remote.Args[1] != "1194" {
		t.Fatalf("unexpected remote directive: %+v", remote)
	}
}

func TestParseInlineBlocksAndSanitize(t *testing.T) {
	input := `client
dev tun
proto udp
remote vpn.example.com 1194
<ca>
-----BEGIN CERTIFICATE-----
MIIBtest
-----END CERTIFICATE-----
</ca>
# a comment that must disappear
auth-user-pass
`
	cfg, err := Parse([]byte(input))
	if err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	if len(cfg.InlineBlocks) != 1 || cfg.InlineBlocks[0].Name != "ca" || !strings.Contains(cfg.InlineBlocks[0].Content, "MIIBtest") {
		t.Fatalf("inline block not preserved: %+v", cfg.InlineBlocks)
	}
	var auth *Directive
	for i := range cfg.Directives {
		if cfg.Directives[i].Name == "auth-user-pass" {
			auth = &cfg.Directives[i]
		}
	}
	if auth == nil || len(auth.Args) != 0 {
		t.Fatalf("bare credential directive not parsed: %+v", auth)
	}
	sanitized, err := Sanitize(cfg)
	if err != nil {
		t.Fatal(err)
	}
	text := string(sanitized)
	if strings.Contains(text, "# a comment") {
		t.Fatal("sanitizer retained comments")
	}
	if !strings.Contains(text, "<ca>\n-----BEGIN CERTIFICATE-----\nMIIBtest") || !strings.Contains(text, `auth-user-pass`) {
		t.Fatalf("sanitized output incorrect:\n%s", text)
	}
}

func TestParseRejectsDangerousDirectivesByDefault(t *testing.T) {
	dangerous := []string{
		"up /bin/sh -c evil",
		"down /bin/sh -c evil",
		"route-up /bin/sh -c evil",
		"client-connect /bin/sh -c evil",
		"client-disconnect /bin/sh -c evil",
		"learn-address /bin/sh -c evil",
		"plugin /tmp/plugin.so evil",
		"tls-verify /bin/sh -c evil",
		"ipchange /bin/sh -c evil",
		"auth-user-pass-verify /bin/sh -c evil via-env",
		"config nested.ovpn",
		"script-security 2",
		"script-security 3",
	}
	for _, line := range dangerous {
		t.Run(strings.Fields(line)[0]+line[strings.Index(line, " "):], func(t *testing.T) {
			input := validOpenVPNConfig() + line + "\n"
			_, err := Parse([]byte(input))
			if err == nil {
				t.Fatalf("dangerous directive %q was accepted", line)
			}
		})
	}
}

func TestParseAllowsScriptSecurityOneAndExplicitAllowlist(t *testing.T) {
	input := validOpenVPNConfig() + "script-security 1\n"
	if _, err := Parse([]byte(input)); err != nil {
		t.Fatalf("script-security 1 rejected: %v", err)
	}

	input = validOpenVPNConfig() + "up /usr/local/bin/trusted-up\n"
	if _, err := ParseWithOptions([]byte(input), ValidateOptions{AllowDangerous: []string{"up"}}); err != nil {
		t.Fatalf("explicitly allowlisted up rejected: %v", err)
	}
	if _, err := ParseWithOptions([]byte(input), ValidateOptions{}); err == nil {
		t.Fatal("up accepted without allowlist")
	}
}

func TestParseRejectsMalformedStructure(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(string) string
	}{
		{"missing client", func(s string) string { return strings.Replace(s, "client\n", "", 1) }},
		{"missing dev", func(s string) string { return strings.Replace(s, "dev tun\n", "", 1) }},
		{"missing proto", func(s string) string { return strings.Replace(s, "proto udp\n", "", 1) }},
		{"missing remote", func(s string) string { return strings.Replace(s, "remote vpn.example.com 1194\n", "", 1) }},
		{"missing tls material", func(s string) string { return strings.Replace(s, "<ca>\nca-data\n</ca>\n", "", 1) }},
		{"bad remote port", func(s string) string { return strings.Replace(s, "1194", "99999", 1) }},
		{"bad device", func(s string) string { return strings.Replace(s, "dev tun", "dev eth0;bad", 1) }},
		{"bad proto", func(s string) string { return strings.Replace(s, "proto udp", "proto gre", 1) }},
		{"nul argument", func(s string) string { return s + "verify-x509-name bad\x00name\n" }},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if _, err := Parse([]byte(tt.mutate(validOpenVPNConfig()))); err == nil {
				t.Fatal("malformed config was accepted")
			}
		})
	}
}

func TestParseRejectsAmbiguousOrUnsupervisedOptions(t *testing.T) {
	for name, extra := range map[string]string{
		"overlong directive":       "verify-x509-name " + strings.Repeat("x", 260),
		"overlong inline data":     "<cert>\n" + strings.Repeat("A", 256) + "\n</cert>",
		"trailing inline tag data": "<cert>\n</cert> trailing\n</cert>",
		"nested config":            "config user.ovpn",
		"daemonization":            "daemon",
		"output file":              "log output.log",
		"management socket":        "management 127.0.0.1 1010",
		"external ip command":      "iproute /usr/local/bin/custom-ip",
	} {
		t.Run(name, func(t *testing.T) {
			_, err := Parse([]byte(validOpenVPNConfig() + extra + "\n"))
			if err == nil {
				t.Fatal("unsupported config was accepted")
			}
		})
	}
}

func TestWriteSanitizedUses0600(t *testing.T) {
	cfg, err := Parse([]byte(validOpenVPNConfig()))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "client.ovpn")
	if err := WriteSanitized(path, cfg); err != nil {
		t.Fatalf("WriteSanitized failed: %v", err)
	}
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && st.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %o, want 600", st.Mode().Perm())
	}
}

func TestBuildNetnsPlanUsesArgvAndIsolation(t *testing.T) {
	plan, err := BuildNetnsPlan("/tmp/client.ovpn", NetnsOptions{Namespace: "testns", HostInterface: "eth0"})
	if err != nil {
		t.Fatalf("BuildNetnsPlan failed: %v", err)
	}
	if plan.Namespace != "testns" || len(plan.Setup) == 0 || len(plan.Cleanup) == 0 {
		t.Fatalf("incomplete plan: %+v", plan)
	}
	wantConfig, err := filepath.Abs("/tmp/client.ovpn")
	if err != nil {
		t.Fatal(err)
	}
	joined := fmt.Sprintf("%s %s", plan.OpenVPN.Name, strings.Join(plan.OpenVPN.Args, " "))
	for _, want := range []string{"netns exec testns", "openvpn", "--config " + wantConfig, "--script-security 1"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("openvpn command missing %q: %s", want, joined)
		}
	}
	for _, command := range append(append([]Command{}, plan.Setup...), plan.Cleanup...) {
		for _, arg := range command.Args {
			if strings.ContainsAny(arg, "\x00\r") {
				t.Fatalf("unsafe control character in argv: %#v", command)
			}
		}
	}
}

func TestBuildNetnsPlanRejectsUnsafeNames(t *testing.T) {
	if _, err := BuildNetnsPlan("/tmp/client.ovpn", NetnsOptions{Namespace: "bad;namespace"}); err == nil {
		t.Fatal("unsafe namespace accepted")
	}
	if _, err := BuildNetnsPlan("/tmp/client.ovpn", NetnsOptions{Namespace: "test", HostInterface: "eth0;bad"}); err == nil {
		t.Fatal("unsafe interface accepted")
	}
}

type recordingRunner struct {
	mu        sync.Mutex
	commands  []string
	failAt    int
	block     chan struct{}
	readyGate chan func()
}

func (r *recordingRunner) RunOpenVPN(ctx context.Context, c Command, state func(bool), _ <-chan struct{}) error {
	ready := func() { state(true) }
	if r.readyGate != nil {
		r.readyGate <- ready
	} else {
		ready()
	}
	return r.Run(ctx, c.Name, c.Args...)
}

func (r *recordingRunner) Run(ctx context.Context, name string, args ...string) error {
	r.mu.Lock()
	idx := len(r.commands)
	r.commands = append(r.commands, name+" "+strings.Join(args, " "))
	block := r.block
	r.mu.Unlock()
	if r.failAt >= 0 && idx == r.failAt {
		return errors.New("injected setup failure")
	}
	if block != nil && strings.Contains(strings.Join(args, " "), "--config") {
		select {
		case <-block:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return nil
}

func TestOpenVPNSupervisorRunsPlanAndStops(t *testing.T) {
	plan, err := BuildNetnsPlan("/tmp/client.ovpn", NetnsOptions{Namespace: "testns"})
	if err != nil {
		t.Fatal(err)
	}
	runner := &recordingRunner{failAt: -1, block: make(chan struct{}), readyGate: make(chan func(), 1)}
	sup, err := NewSupervisor(plan, SupervisorOptions{Runner: runner, SkipPreflight: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := sup.Start(context.Background()); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	if status := sup.Status(); status.State != "starting" || !status.StartedAt.IsZero() {
		t.Fatalf("before initialization: %+v", status)
	}
	ready := <-runner.readyGate
	ready()
	if sup.Status().State != "running" {
		t.Fatalf("state = %+v, want running", sup.Status())
	}
	close(runner.block)
	if err := sup.Stop(context.Background()); err != nil {
		t.Fatalf("Stop failed: %v", err)
	}
	runner.mu.Lock()
	commands := append([]string(nil), runner.commands...)
	runner.mu.Unlock()
	wantConfig, err := filepath.Abs("/tmp/client.ovpn")
	if err != nil {
		t.Fatal(err)
	}
	if len(commands) < 2 || !strings.Contains(commands[0], "-P OUTPUT DROP") || !strings.Contains(strings.Join(commands, "\n"), "--config "+wantConfig) {
		t.Fatalf("unexpected commands: %#v", commands)
	}
}

func TestOpenVPNSupervisorRollsBackFailedSetup(t *testing.T) {
	plan, err := BuildNetnsPlan("/tmp/client.ovpn", NetnsOptions{Namespace: "testns", HostInterface: "eth0"})
	if err != nil {
		t.Fatal(err)
	}
	runner := &recordingRunner{failAt: 1}
	sup, err := NewSupervisor(plan, SupervisorOptions{Runner: runner, SkipPreflight: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := sup.Start(context.Background()); err == nil {
		t.Fatal("setup failure unexpectedly succeeded")
	}
	if sup.Status().State != "failed" {
		t.Fatalf("state = %+v, want failed", sup.Status())
	}
	runner.mu.Lock()
	commands := append([]string(nil), runner.commands...)
	runner.mu.Unlock()
	var sawCleanup bool
	for _, command := range commands {
		if strings.Contains(command, "netns del testns") {
			sawCleanup = true
		}
	}
	if !sawCleanup {
		t.Fatalf("cleanup commands missing after rollback: %#v", commands)
	}
}

func TestOpenVPNSupervisorLeavesExistingNamespaceAlone(t *testing.T) {
	plan, err := BuildNetnsPlan("/tmp/client.ovpn", NetnsOptions{Namespace: "testns", HostInterface: "eth0"})
	if err != nil {
		t.Fatal(err)
	}
	runner := &recordingRunner{failAt: 0}
	sup, err := NewSupervisor(plan, SupervisorOptions{Runner: runner, SkipPreflight: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := sup.Start(context.Background()); err == nil {
		t.Fatal("namespace creation failure was ignored")
	}
	if len(runner.commands) != 1 || !strings.Contains(runner.commands[0], "netns add testns") {
		t.Fatalf("failed creation executed extra commands: %v", runner.commands)
	}
}

func TestOpenVPNSupervisorStopsProxyAndCleansUpAfterOpenVPNExits(t *testing.T) {
	plan, err := BuildNetnsPlan("/tmp/client.ovpn", NetnsOptions{Namespace: "testns", HostInterface: "eth0"})
	if err != nil {
		t.Fatal(err)
	}
	runner := &recordingRunner{failAt: -1, block: make(chan struct{})}
	proxyStopped := make(chan struct{})
	sup, err := NewSupervisor(plan, SupervisorOptions{
		Runner: runner, SkipPreflight: true,
		StartProxy: func(ctx context.Context) (*ProxyProcess, error) {
			return &ProxyProcess{Wait: func() error {
				<-ctx.Done()
				close(proxyStopped)
				return nil
			}}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := sup.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	done := sup.done
	close(runner.block)
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("supervisor did not clean up after process exit")
	}
	select {
	case <-proxyStopped:
	default:
		t.Fatal("proxy survived OpenVPN exit")
	}
	if status := sup.Status(); status.State != "failed" || status.LastError != "openvpn exited unexpectedly" {
		t.Fatalf("unexpected exit status: %+v", status)
	}
	if last := runner.commands[len(runner.commands)-1]; !strings.Contains(last, "netns del testns") {
		t.Fatalf("namespace cleanup did not finish: %q", last)
	}
}

func TestOpenVPNSupervisorPreflightFailsClosedWhenUnprivileged(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("test is specific to unprivileged execution")
	}
	plan, err := BuildNetnsPlan("/tmp/client.ovpn", NetnsOptions{Namespace: "testns"})
	if err != nil {
		t.Fatal(err)
	}
	sup, err := NewSupervisor(plan, SupervisorOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := sup.Start(context.Background()); err == nil {
		t.Fatal("unprivileged start unexpectedly succeeded")
	}
	if sup.Status().State != "failed" || sup.Status().LastError == "" {
		t.Fatalf("unexpected fail-closed status: %+v", sup.Status())
	}
}

func TestOpenVPNPreflightRejectsMissingBinary(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	plan, err := BuildNetnsPlan("/tmp/client.ovpn", NetnsOptions{
		IPBinary: executable, OpenVPNBinary: filepath.Join(t.TempDir(), "missing-openvpn"),
	})
	if err != nil {
		t.Fatal(err)
	}
	sup, err := NewSupervisor(plan, SupervisorOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := sup.preflightLinux(0); err == nil || err.Error() != "required openvpn binary is unavailable" {
		t.Fatalf("missing binary preflight = %v", err)
	}
}

func TestFileMaterialMustBeInline(t *testing.T) {
	for _, name := range strings.Fields("auth-user-pass ca capath cert key tls-auth tls-crypt tls-crypt-v2 dh extra-certs crl-verify pkcs12 secret http-proxy-user-pass") {
		if _, err := Parse([]byte(validOpenVPNConfig() + name + " local-file\n")); err == nil {
			t.Errorf("accepted external %s", name)
		}
	}
	for _, name := range strings.Fields("tls-auth tls-crypt tls-crypt-v2 dh extra-certs crl-verify secret") {
		if _, err := Parse([]byte(validOpenVPNConfig() + "<" + name + ">\nkey-data\n</" + name + ">\n")); err != nil {
			t.Errorf("inline %s: %v", name, err)
		}
	}
}

func TestStopReturnsAndRetriesFailedCleanup(t *testing.T) {
	plan, err := BuildNetnsPlan("/tmp/client.ovpn", NetnsOptions{Namespace: "cleanup", HostInterface: "eth0"})
	if err != nil {
		t.Fatal(err)
	}
	runner := &recordingRunner{block: make(chan struct{}), failAt: len(plan.Setup) + 1}
	sup, err := NewSupervisor(plan, SupervisorOptions{Runner: runner, SkipPreflight: true})
	if err != nil {
		t.Fatal(err)
	}
	if err = sup.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err = sup.Stop(context.Background()); err == nil {
		t.Fatal("lost namespace cleanup failure")
	}
	if len(runner.commands) != len(plan.Setup)+1+len(plan.Cleanup) {
		t.Fatalf("incomplete rollback after first failure: %v", runner.commands)
	}
	if err = sup.Stop(context.Background()); err != nil {
		t.Fatalf("retry: %v", err)
	}
	if status := sup.Status(); status.State != "stopped" || status.LastError != "" {
		t.Fatalf("after retry: %+v", status)
	}
	if len(runner.commands) != len(plan.Setup)+1+len(plan.Cleanup)+1 {
		t.Fatalf("retry repeated successful cleanup: %v", runner.commands)
	}
}

func TestSplitTunnelAndPersistTun(t *testing.T) {
	for _, line := range []string{"route-nopull", "redirect-private", "pull-filter ignore redirect-gateway", "pull-filter accept route", "pull-filter reject route-ipv6", "pull-filter ignore \"dhcp-option DNS\"", "pull-filter ignore redir"} {
		if _, err := Parse([]byte(validOpenVPNConfig() + line + "\n")); !errors.Is(err, ErrSplitTunnel) {
			t.Errorf("accepted %s: %v", line, err)
		}
	}
	cfg, err := Parse([]byte(validOpenVPNConfig() + "keepalive 5 120\n"))
	if err != nil {
		t.Fatal(err)
	}
	data, err := Sanitize(cfg)
	if err != nil || strings.Contains(string(data), "persist-tun") || !strings.Contains(string(data), "persist-key") {
		t.Fatal("sanitizer lost persistence policy", err)
	}
	plan, err := BuildNetnsPlan("/tmp/client.ovpn", NetnsOptions{HostInterface: "eth0", Profile: cfg, Device: "tun123", Remotes: []Remote{{Addr: netip.MustParseAddr("8.8.8.8"), Proto: "udp", Port: 1194}}})
	if err != nil {
		t.Fatal(err)
	}
	wantMgmt, err := filepath.Abs("/tmp/client.mgmt")
	if err != nil {
		t.Fatal(err)
	}
	cmd := strings.Join(plan.OpenVPN.Args, " ")
	if !strings.Contains(cmd, "--management "+wantMgmt+" unix --ping 5 --ping-restart 30") {
		t.Fatal(cmd)
	}
	var commands []string
	for _, c := range plan.Setup {
		commands = append(commands, strings.Join(c.Args, " "))
	}
	setup := strings.Join(commands, "\n")
	_, uplink := vethNames(plan.Namespace)
	firstUp := strings.Index(setup, " up\n")
	for _, table := range []string{"iptables", "ip6tables"} {
		for _, chain := range []string{"OUTPUT", "INPUT", "FORWARD"} {
			i := strings.Index(setup, table+" -P "+chain+" DROP")
			if i < 0 || i >= firstUp {
				t.Fatalf("missing %s %s before uplink", table, chain)
			}
		}
	}
	if !strings.Contains(setup, "-o "+uplink+" -d 8.8.8.8 -p udp --dport 1194 -j ACCEPT") || !strings.Contains(setup, "-o tun123 -j ACCEPT") {
		t.Fatal(setup)
	}
}

func TestManagementGateSequence(t *testing.T) {
	management, client := net.Pipe()
	states := make(chan bool, 8)
	reconnect := make(chan struct{}, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		handleManagement(context.Background(), client, func(up bool) { states <- up }, reconnect)
	}()
	defer management.Close()
	management.SetDeadline(time.Now().Add(2 * time.Second))
	reader := bufio.NewReader(management)
	for _, want := range []string{"state on\n", "state\n"} {
		if got, err := reader.ReadString('\n'); err != nil || got != want {
			t.Fatal(got, err)
		}
	}
	reconnect <- struct{}{}
	if got, err := reader.ReadString('\n'); err != nil || got != "signal SIGUSR1\n" {
		t.Fatal(got, err)
	}
	for _, state := range []string{"CONNECTED,SUCCESS", "RECONNECTING,", "WAIT,", "AUTH,", "RESOLVE,", "CONNECTED,SUCCESS", "EXITING,"} {
		if _, err := fmt.Fprintf(management, ">STATE:100,%s,\n", state); err != nil {
			t.Fatal(err)
		}
		select {
		case got := <-states:
			if got != (state == "CONNECTED,SUCCESS") {
				t.Fatal(state)
			}
		case <-time.After(time.Second):
			t.Fatal("no transition")
		}
	}
	management.Close()
	<-done
	if <-states {
		t.Fatal("open on management EOF")
	}
}

func TestWriteManagedStripsSupervisedOptions(t *testing.T) {
	input := validOpenVPNConfig() + "ping 2\nping-restart 12\nping-exit 15\nkeepalive 4 16\nremote-random-hostname\n"
	cfg, err := Parse([]byte(input))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "managed.ovpn")
	if err := WriteManaged(path, cfg); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	expected, err := Parse([]byte(strings.Replace(validOpenVPNConfig(), "persist-tun\n", "", 1)))
	if err != nil {
		t.Fatal(err)
	}
	want, err := Sanitize(expected)
	if err != nil || string(data) != string(want) {
		t.Fatal("unexpected managed profile", err)
	}
}

func TestPinRemotesRejectsZeroNetwork(t *testing.T) {
	for _, host := range []string{"0.10.2.1", "::ffff:0.10.2.1"} {
		cfg, err := Parse([]byte(strings.Replace(validOpenVPNConfig(), "vpn.example.com", host, 1)))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := PinRemotes(context.Background(), cfg, NetnsOptions{HostInterface: "eth0"}); err == nil {
			t.Errorf("pinned %s", host)
		}
	}
}
