package openvpn

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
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
	Device string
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
		namespace = "bbvpn"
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

	plan.OpenVPN = Command{
		Name: ipBinary,
		Args: []string{
			"netns", "exec", namespace, openvpnBinary,
			"--cd", filepath.Dir(configPath),
			"--config", configPath,
			"--auth-nocache",
		},
	}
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

var ErrPrerequisite = errors.New("OpenVPN prerequisite unavailable")

type CommandRunner interface {
	RunOpenVPN(ctx context.Context, command Command, ready func()) error
	Run(ctx context.Context, name string, args ...string) error
}

type systemRunner struct{}

func (systemRunner) Run(ctx context.Context, name string, args ...string) error {
	cmd := childprocess.Command(ctx, name, args...)
	return cmd.Run()
}

// Consume OpenVPN's initialization notification without retaining its logs.
// Keep only a bounded prefix of each line, including on malformed output.
type readinessLog struct {
	line      []byte
	truncated bool
	ready     func()
}

func (l *readinessLog) Write(p []byte) (int, error) {
	for _, c := range p {
		if c == '\n' {
			if !l.truncated && l.ready != nil && strings.TrimSpace(string(l.line)) == "Initialization Sequence Completed" {
				l.ready()
				l.ready = nil
			}
			l.line = l.line[:0]
			l.truncated = false
		} else if len(l.line) < 512 {
			l.line = append(l.line, c)
		} else {
			l.truncated = true
		}
	}
	return len(p), nil
}

func (systemRunner) RunOpenVPN(ctx context.Context, command Command, ready func()) error {
	args := append(append([]string{}, command.Args...), "--verb", "3", "--suppress-timestamps")
	cmd := childprocess.Command(ctx, command.Name, args...)
	log := &readinessLog{ready: ready}
	cmd.Stdout, cmd.Stderr = log, log
	return cmd.Run()
}

type SupervisorOptions struct {
	Runner        CommandRunner
	SkipPreflight bool
	StartProxy    func(context.Context) (func() error, error)
}

type Supervisor struct {
	plan       *LaunchPlan
	runner     CommandRunner
	skipPre    bool
	startProxy func(context.Context) (func() error, error)

	// Serialize Start and Stop while allowing status reads during rollback.
	operations sync.Mutex
	mu         sync.Mutex
	state      string
	lastErr    string
	started    time.Time
	cancel     context.CancelFunc
	done       chan struct{}
	cleanup    []Command
	cleanupErr error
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
			return fmt.Errorf("%w: %w", ErrPrerequisite, err)
		}
	}
	s.state = "starting"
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
	var waitProxy func() error
	if s.startProxy != nil {
		var err error
		waitProxy, err = s.startProxy(runCtx)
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
	ready := func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.done == done && s.state == "starting" {
			s.state = "running"
			s.started = time.Now()
		}
	}
	go func() {
		exits := make(chan string, 2)
		go func() {
			_ = s.runner.RunOpenVPN(runCtx, s.plan.OpenVPN, ready)
			exits <- "openvpn"
		}()
		if waitProxy != nil {
			go func() { _ = waitProxy(); exits <- "OpenVPN SOCKS proxy" }()
		}
		exited := <-exits
		s.mu.Lock()
		if s.state != "stopping" {
			s.setFailed(exited + " exited unexpectedly")
		}
		s.mu.Unlock()
		cancel()
		if waitProxy != nil {
			<-exits
		}
		s.mu.Lock()
		s.cleanupErr = s.rollbackLocked()
		if s.cleanupErr != nil {
			s.setFailed(s.cleanupErr.Error())
		} else if s.state == "stopping" {
			s.state = "stopped"
		}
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
			s.state = "stopped"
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
		return errors.New("openvpn network namespaces require Linux")
	}
	return s.preflightLinux(os.Geteuid())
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
	State     string    `json:"state"`
	LastError string    `json:"last_error,omitempty"`
	StartedAt time.Time `json:"started_at,omitempty"`
}

// Done returns nil if the child has already exited.
func (s *Supervisor) Done() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.done
}

func (s *Supervisor) Status() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	return Status{State: s.state, LastError: s.lastErr, StartedAt: s.started}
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
	s.state = "failed"
	s.lastErr = message
}
