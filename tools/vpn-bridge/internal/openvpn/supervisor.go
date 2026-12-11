package openvpn

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"brandbrowser/tools/vpn-bridge/internal/childprocess"
)

type Command struct {
	Name string   `json:"name"`
	Args []string `json:"args"`
}

type LaunchPlan struct {
	Namespace       string    `json:"namespace"`
	ConfigPath      string    `json:"config_path"`
	Setup           []Command `json:"setup"`
	OpenVPN         Command   `json:"openvpn"`
	Cleanup         []Command `json:"cleanup"`
	undo            map[int]Command
	needsForwarding bool
}

type NetnsOptions struct {
	Namespace     string
	IPBinary      string
	OpenVPNBinary string
	HostInterface string
	// Device is the dedicated interface used by a managed SOCKS process.
	Device  string
	Remotes []Remote
	Profile *Config
	// UseProfileScriptSecurity preserves the validated profile's script level.
	UseProfileScriptSecurity bool
}

// BuildNetnsPlan constructs an argument-vector launch plan. No shell is used
// at any stage. When HostInterface is supplied the plan includes a veth pair,
// default route and masquerade commands; otherwise it targets an
// already provisioned namespace and only enables loopback.
func BuildNetnsPlan(configPath string, opts NetnsOptions) (*LaunchPlan, error) {
	if configPath == "" || strings.ContainsAny(configPath, "\x00\r\n") {
		return nil, errors.New("openvpn config path is invalid")
	}
	configPath, err := filepath.Abs(configPath)
	if err != nil {
		return nil, errors.New("failed resolving openvpn config path")
	}
	namespace := opts.Namespace
	if namespace == "" {
		namespace = DefaultNamespace(configPath)
	}
	if !validNamespace(namespace) {
		return nil, errors.New("network namespace name is invalid")
	}
	ipBinary := opts.IPBinary
	if ipBinary == "" {
		ipBinary = "ip"
	}
	openvpnBinary := opts.OpenVPNBinary
	if openvpnBinary == "" {
		openvpnBinary = "openvpn"
	}
	if strings.ContainsAny(ipBinary, " \t\r\n\x00") || strings.ContainsAny(openvpnBinary, " \t\r\n\x00") {
		return nil, errors.New("binary path contains invalid whitespace")
	}

	plan := &LaunchPlan{Namespace: namespace, ConfigPath: configPath}
	if opts.HostInterface != "" {
		if !validInterface(opts.HostInterface) {
			return nil, errors.New("host interface name is invalid")
		}
		plan.needsForwarding = true
		hostVeth, nsVeth := vethNames(namespace)
		// A namespace gets its own /30 from the benchmarking range.
		hash := sha256.Sum256([]byte(namespace))
		prefix := fmt.Sprintf("198.%d.%d.", 18+hash[0]%2, hash[1])
		base := hash[2] & 0xfc
		hostIP := fmt.Sprintf("%s%d", prefix, base+1)
		nsIP := fmt.Sprintf("%s%d", prefix, base+2)
		subnet := fmt.Sprintf("%s%d/30", prefix, base)
		// Refuse to replace an existing host route. Its inverse is owned
		// only after a successful add, like the link and namespace.
		plan.Setup = []Command{
			{Name: ipBinary, Args: []string{"netns", "add", namespace}},
			{Name: ipBinary, Args: []string{"link", "add", hostVeth, "type", "veth", "peer", "name", nsVeth}},
			{Name: ipBinary, Args: []string{"link", "set", nsVeth, "netns", namespace}},
			{Name: ipBinary, Args: []string{"addr", "add", hostIP + "/30", "dev", hostVeth, "noprefixroute"}},
			{Name: ipBinary, Args: []string{"route", "add", subnet, "dev", hostVeth}},
			{Name: ipBinary, Args: []string{"link", "set", hostVeth, "up"}},
			{Name: ipBinary, Args: []string{"netns", "exec", namespace, ipBinary, "addr", "add", nsIP + "/30", "dev", nsVeth}},
			{Name: ipBinary, Args: []string{"netns", "exec", namespace, ipBinary, "link", "set", nsVeth, "up"}},
			{Name: ipBinary, Args: []string{"netns", "exec", namespace, ipBinary, "link", "set", "lo", "up"}},
			{Name: ipBinary, Args: []string{"netns", "exec", namespace, ipBinary, "route", "add", "default", "via", hostIP}},
			{Name: "iptables", Args: []string{"-t", "nat", "-A", "POSTROUTING", "-s", subnet, "-o", opts.HostInterface, "-m", "comment", "--comment", namespace, "-j", "MASQUERADE"}},
		}
		plan.Cleanup = []Command{
			{Name: "iptables", Args: []string{"-t", "nat", "-D", "POSTROUTING", "-s", subnet, "-o", opts.HostInterface, "-m", "comment", "--comment", namespace, "-j", "MASQUERADE"}},
			{Name: ipBinary, Args: []string{"link", "del", hostVeth}},
			{Name: ipBinary, Args: []string{"netns", "del", namespace}},
		}
		plan.undo = map[int]Command{0: plan.Cleanup[2], 1: plan.Cleanup[1], len(plan.Setup) - 1: plan.Cleanup[0]}
	} else {
		plan.Setup = []Command{
			{Name: ipBinary, Args: []string{"netns", "exec", namespace, ipBinary, "link", "set", "lo", "up"}},
		}
		plan.Cleanup = nil
	}

	// A newly created namespace starts with both veth ends down. Install
	// both family policies before bringing either interface up.
	pos := 0
	nsVeth := ""
	if opts.HostInterface != "" {
		pos = 3
		_, nsVeth = vethNames(namespace)
	}
	rules, err := firewallCommands(ipBinary, namespace, opts.Device, nsVeth, opts.Remotes)
	if err != nil {
		return nil, err
	}
	if plan.needsForwarding {
		delete(plan.undo, len(plan.Setup)-1)
		plan.undo[len(plan.Setup)+len(rules)-1] = plan.Cleanup[0]
	} else {
		plan.undo = make(map[int]Command)
		for i, rule := range rules {
			if rule.Args[4] == "-I" {
				args := append([]string{}, rule.Args[:4]...)
				args = append(args, "-D", rule.Args[5])
				args = append(args, rule.Args[7:]...)
				undo := Command{rule.Name, args}
				plan.undo[i] = undo
				plan.Cleanup = append(plan.Cleanup, undo)
			}
		}
		slices.Reverse(plan.Cleanup)
	}
	plan.Setup = slices.Insert(plan.Setup, pos, rules...)

	plan.OpenVPN = Command{
		Name: ipBinary,
		Args: []string{
			"netns", "exec", namespace, openvpnBinary,
			"--cd", filepath.Dir(configPath),
			"--pull-filter", "ignore", "ping", "--pull-filter", "ignore", "keepalive",
			"--config", configPath,
			"--auth-nocache",
		},
	}
	ping, restart := 10, 30
	if opts.Profile != nil {
		ping, restart = opts.Profile.pingIntervals()
	}
	plan.OpenVPN.Args = append(plan.OpenVPN.Args, "--management", strings.TrimSuffix(configPath, filepath.Ext(configPath))+".mgmt", "unix",
		"--ping", strconv.Itoa(ping), "--ping-restart", strconv.Itoa(restart))
	if !opts.UseProfileScriptSecurity {
		// Level 1 permits OpenVPN's built-in networking commands.
		plan.OpenVPN.Args = append(plan.OpenVPN.Args, "--script-security", "1")
	}
	if opts.Device != "" {
		if !validDevice(opts.Device) || len(opts.Device) > 15 {
			return nil, errors.New("OpenVPN tunnel device name is invalid")
		}
		plan.OpenVPN.Args = append(plan.OpenVPN.Args, "--dev", opts.Device, "--dev-type", opts.Device[:3], "--redirect-gateway", "def1")
	}
	return plan, nil
}

// DefaultNamespace derives a stable Linux namespace name for a tunnel ID.
func DefaultNamespace(tunnelID string) string {
	hash := sha256.Sum256([]byte(tunnelID))
	return fmt.Sprintf("bbvpn-%x", hash[:9])
}

func validNamespace(s string) bool {
	if s == "" || len(s) > 24 || s[0] == '-' || s[0] == '.' {
		return false
	}
	for _, r := range s {
		if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != '_' && r != '-' && r != '.' {
			return false
		}
	}
	return true
}

func validInterface(s string) bool {
	return validNamespace(s) && len(s) <= 15
}

func vethNames(namespace string) (string, string) {
	hash := sha256.Sum256([]byte(namespace))
	suffix := fmt.Sprintf("%x", hash[:6])
	return "bbh" + suffix, "bbp" + suffix
}

var (
	ErrPrerequisite        = errors.New("OpenVPN prerequisite unavailable")
	ErrUnsupportedPlatform = errors.New("OpenVPN network namespaces require Linux")
)

const ReasonUnsupportedPlatform = "ovpn_unsupported_platform"

type CommandRunner interface {
	RunOpenVPN(ctx context.Context, command Command, state func(bool), reconnect <-chan struct{}) error
	Run(ctx context.Context, name string, args ...string) error
}

type systemRunner struct{}

func (systemRunner) Run(ctx context.Context, name string, args ...string) error {
	cmd := childprocess.Command(ctx, name, args...)
	return cmd.Run()
}

type SupervisorOptions struct {
	Runner        CommandRunner
	SkipPreflight bool
	StartProxy    func(context.Context) (*ProxyProcess, error)
}

type Supervisor struct {
	plan       *LaunchPlan
	runner     CommandRunner
	skipPre    bool
	startProxy func(context.Context) (*ProxyProcess, error)

	// Serialize Start and Stop while allowing status reads during rollback.
	operations  sync.Mutex
	mu          sync.Mutex
	state       string
	lastErr     string
	started     time.Time
	cancel      context.CancelFunc
	done        chan struct{}
	cleanup     []Command
	cleanupErr  error
	reason      string
	control     io.WriteCloser
	reconnect   chan struct{}
	verify      chan struct{}
	verifyTimer *time.Timer
	sawDown     bool
}

func NewSupervisor(plan *LaunchPlan, opts SupervisorOptions) (*Supervisor, error) {
	if plan == nil {
		return nil, errors.New("openvpn launch plan is nil")
	}
	runner := opts.Runner
	if runner == nil {
		runner = systemRunner{}
	}
	return &Supervisor{plan: plan, runner: runner, skipPre: opts.SkipPreflight, startProxy: opts.StartProxy, state: "stopped"}, nil
}

func (s *Supervisor) Start(ctx context.Context) error {
	s.operations.Lock()
	defer s.operations.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.done != nil || len(s.cleanup) != 0 {
		return errors.New("openvpn tunnel is already running")
	}
	s.started = time.Time{}
	if !s.skipPre {
		if err := s.Preflight(); err != nil {
			s.setFailed(err.Error())
			s.reason = "ovpn_privilege_missing"
			if errors.Is(err, ErrUnsupportedPlatform) {
				s.reason = ReasonUnsupportedPlatform
			}
			return err
		}
	}
	s.state = "starting"
	s.reason = "handshaking"
	for i, command := range s.plan.Setup {
		if err := s.runner.Run(ctx, command.Name, command.Args...); err != nil {
			s.cleanupErr = s.rollbackLocked()
			s.setFailed("failed preparing network namespace")
			return errors.Join(errors.New(s.lastErr), s.cleanupErr)
		}
		if undo, ok := s.plan.undo[i]; ok {
			s.cleanup = append(s.cleanup, undo)
		}
	}

	runCtx, cancel := context.WithCancel(context.Background())
	var proxy *ProxyProcess
	if s.startProxy != nil {
		var err error
		proxy, err = s.startProxy(runCtx)
		if err != nil {
			cancel()
			s.cleanupErr = s.rollbackLocked()
			s.setFailed("failed starting OpenVPN SOCKS proxy")
			return errors.Join(errors.New(s.lastErr), s.cleanupErr)
		}
	}
	done := make(chan struct{})
	s.cancel = cancel
	s.done = done
	s.lastErr = ""
	if proxy != nil {
		s.control = proxy.Control
	}
	reconnect := make(chan struct{}, 1)
	s.reconnect = reconnect
	startup := time.AfterFunc(10*time.Second, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.done == done && s.state == "starting" {
			s.state, s.reason = "blocked", "ovpn_reconnecting"
		}
	})
	state := func(connected bool) {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.done != done || s.state == "stopping" || s.state == "failed" {
			return
		}
		if s.verify != nil && connected && !s.sawDown {
			return
		}
		if !connected {
			s.sawDown = true
		}
		if err := s.gateLocked(connected); err != nil {
			cancel()
			return
		}
		if connected {
			startup.Stop()
			s.finishVerifyLocked()
		}
	}
	go func() {
		exits := make(chan string, 2)
		go func() {
			_ = s.runner.RunOpenVPN(runCtx, s.plan.OpenVPN, state, reconnect)
			exits <- "openvpn"
		}()
		if proxy != nil {
			go func() { _ = proxy.Wait(); exits <- "OpenVPN SOCKS proxy" }()
		}
		exited := <-exits
		startup.Stop()
		s.mu.Lock()
		_ = s.gateOnExitLocked()
		if s.state != "stopping" {
			s.setFailed(exited + " exited unexpectedly")
		}
		s.mu.Unlock()
		cancel()
		if proxy != nil {
			<-exits
		}
		s.mu.Lock()
		s.cleanupErr = s.rollbackLocked()
		if s.cleanupErr != nil {
			s.setFailed(s.cleanupErr.Error())
		} else if s.state == "stopping" {
			s.state, s.reason = "stopped", ""
		}
		s.finishVerifyLocked()
		s.control = nil
		s.cancel = nil
		s.done = nil
		close(done)
		s.mu.Unlock()
	}()
	return nil
}

func (s *Supervisor) Stop(ctx context.Context) error {
	s.operations.Lock()
	defer s.operations.Unlock()
	s.mu.Lock()
	cancel := s.cancel
	done := s.done
	if cancel == nil || done == nil {
		retry := len(s.cleanup) != 0
		s.cleanupErr = s.rollbackLocked()
		err := s.cleanupErr
		if err != nil {
			s.setFailed(err.Error())
		} else if retry || s.state != "failed" {
			s.state, s.reason = "stopped", ""
			s.lastErr = ""
		}
		s.mu.Unlock()
		return err
	}
	s.state = "stopping"
	s.mu.Unlock()
	cancel()
	select {
	case <-done:
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.cleanupErr
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Supervisor) Preflight() error {
	if runtime.GOOS != "linux" {
		return ErrUnsupportedPlatform
	}
	if err := s.preflightLinux(os.Geteuid()); err != nil {
		return fmt.Errorf("%w: %w", ErrPrerequisite, err)
	}
	return nil
}

func (s *Supervisor) preflightLinux(euid int) error {
	if euid != 0 {
		return errors.New("openvpn network namespace setup requires elevated privileges")
	}
	checked := make(map[string]struct{})
	check := func(binary, description string) error {
		if binary == "" {
			return errors.New(description + " binary is empty")
		}
		if _, ok := checked[binary]; ok {
			return nil
		}
		checked[binary] = struct{}{}
		if _, err := exec.LookPath(binary); err != nil {
			return errors.New("required " + description + " binary is unavailable")
		}
		return nil
	}
	if err := check(s.plan.OpenVPN.Name, "ip"); err != nil {
		return err
	}
	for _, command := range s.plan.Setup {
		if command.Name == s.plan.OpenVPN.Name {
			continue
		}
		if err := check(command.Name, command.Name); err != nil {
			return err
		}
	}
	openvpnBinary := "openvpn"
	// The executable is embedded in the command vector after netns exec. Use
	// the conventional name unless a custom path was placed in the plan.
	for i, arg := range s.plan.OpenVPN.Args {
		if arg == "exec" && i+2 < len(s.plan.OpenVPN.Args) {
			openvpnBinary = s.plan.OpenVPN.Args[i+2]
			break
		}
	}
	if err := check(openvpnBinary, "openvpn"); err != nil {
		return err
	}
	for _, binary := range []string{"iptables", "ip6tables"} {
		if err := check(binary, binary); err != nil {
			return err
		}
	}
	// Namespace entry requires SYS_ADMIN even with a pre-provisioned
	// uplink. UID zero alone does not grant these inside a container.
	procStatus, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return errors.New("unable to verify OpenVPN namespace capabilities")
	}
	var effective uint64
	for line := range strings.SplitSeq(string(procStatus), "\n") {
		if value, ok := strings.CutPrefix(line, "CapEff:"); ok {
			effective, _ = strconv.ParseUint(strings.TrimSpace(value), 16, 64)
			break
		}
	}
	const required = 1<<12 | 1<<21 // CAP_NET_ADMIN and CAP_SYS_ADMIN.
	if effective&required != required {
		return errors.New("OpenVPN requires network and namespace administration capabilities")
	}
	if !s.plan.needsForwarding {
		if _, err := os.Stat(filepath.Join("/var/run/netns", s.plan.Namespace)); err != nil {
			return errors.New("required OpenVPN network namespace is unavailable")
		}
	}
	if s.plan.needsForwarding {
		forwarding, err := os.ReadFile("/proc/sys/net/ipv4/ip_forward")
		if err != nil || strings.TrimSpace(string(forwarding)) != "1" {
			return errors.New("OpenVPN host-interface setup requires IPv4 forwarding")
		}
	}
	return nil
}

type Status struct {
	ReasonCode string
	State      string    `json:"state"`
	LastError  string    `json:"last_error,omitempty"`
	StartedAt  time.Time `json:"started_at,omitempty"`
}

// Done returns nil if the child has already exited.
func (s *Supervisor) Done() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.done
}

// OwnsNamespace reports whether this tunnel is active or still needs rollback.
func (s *Supervisor) OwnsNamespace(namespace string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.plan.Namespace == namespace && (s.done != nil || len(s.cleanup) != 0)
}

func (s *Supervisor) Status() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	return Status{State: s.state, ReasonCode: s.reason, LastError: s.lastErr, StartedAt: s.started}
}

// Called with mu held. Start and Stop are serialized, and done stays open
// throughout asynchronous cleanup, so exactly one caller owns this batch.
func (s *Supervisor) rollbackLocked() error {
	commands := s.cleanup
	s.mu.Unlock()
	var failed []Command
	var errs []error
	for i := len(commands) - 1; i >= 0; i-- {
		command := commands[i]
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		err := s.runner.Run(ctx, command.Name, command.Args...)
		cancel()
		if err != nil {
			failed = append(failed, command)
			errs = append(errs, fmt.Errorf("failed cleaning up OpenVPN network namespace with %s: %w", command.Name, err))
		}
	}
	slices.Reverse(failed)
	s.mu.Lock()
	s.cleanup = failed
	return errors.Join(errs...)
}

func (s *Supervisor) setFailed(message string) {
	s.reason = "tunnel_unavailable"
	s.state = "failed"
	s.lastErr = message
}

func (s *Supervisor) gateOnExitLocked() error {
	if s.control == nil {
		return nil
	}
	_, err := s.control.Write([]byte{'K'})
	s.control.Close()
	s.control = nil
	return err
}

func (s *Supervisor) gateLocked(connected bool) error {
	signal := byte('K')
	if connected {
		signal = 'R'
	}
	if s.control != nil {
		if _, err := s.control.Write([]byte{signal}); err != nil {
			s.setFailed("OpenVPN proxy control unavailable")
			return err
		}
	}
	if connected {
		s.state, s.reason = "running", ""
		if s.started.IsZero() {
			s.started = time.Now()
		}
	} else if s.state != "starting" {
		s.state, s.reason = "blocked", "ovpn_reconnecting"
	}
	return nil
}

func (s *Supervisor) finishVerifyLocked() {
	if s.verify != nil {
		s.verifyTimer.Stop()
		close(s.verify)
		s.verify = nil
		s.verifyTimer = nil
	}
}

func (s *Supervisor) Reverify(ctx context.Context) error {
	s.mu.Lock()
	if s.done == nil || s.state == "stopping" || s.state == "failed" {
		s.mu.Unlock()
		return errors.New("OpenVPN tunnel unavailable")
	}
	if s.verify == nil {
		if err := s.gateLocked(false); err != nil {
			s.cancel()
			s.mu.Unlock()
			return err
		}
		s.state, s.reason = "blocked", "ovpn_reconnecting"
		wait := make(chan struct{})
		s.verify = wait
		s.verifyTimer = time.AfterFunc(10*time.Second, func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.verify == wait {
				s.finishVerifyLocked()
			}
		})
		s.sawDown = false
		select {
		case s.reconnect <- struct{}{}:
		default:
		}
	}
	wait := s.verify
	s.mu.Unlock()
	select {
	case <-wait:
	case <-ctx.Done():
	}
	return ctx.Err()
}
