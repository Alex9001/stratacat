package wireguard

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os/exec"
	"runtime"
	"sync"
	"time"

	"brandbrowser/tools/vpn-bridge/internal/childprocess"
	"brandbrowser/tools/vpn-bridge/internal/socks5"
)

// Supervisor owns a wireproxy child process. It deliberately invokes the
// binary directly (no shell) and never logs or exposes configuration content.
type Supervisor struct {
	Binary         string
	ConfigPath     string
	backend        string
	listener       net.Listener
	publicEndpoint string

	mu      sync.Mutex
	cmd     *exec.Cmd
	cancel  context.CancelFunc
	done    chan struct{}
	state   string
	lastErr string
	started time.Time
}

func NewSupervisor(binary, configPath, backend string) *Supervisor {
	if binary == "" {
		binary = "wireproxy"
	}
	return &Supervisor{Binary: binary, ConfigPath: configPath, backend: backend, state: "stopped"}
}

func (s *Supervisor) Start(ctx context.Context) error {
	s.mu.Lock()
	if err := s.startLocked(ctx); err != nil {
		s.mu.Unlock()
		return err
	}
	listener, cmd, done, cancel := s.listener, s.cmd, s.done, s.cancel
	s.mu.Unlock()

	wait, stop := context.WithTimeout(ctx, 5*time.Second)
	defer stop()
	err := s.waitReady(wait, cmd.Process.Pid, done)
	s.mu.Lock()
	if err == nil && wait.Err() == nil && s.done == done && s.state == "starting" {
		s.publicEndpoint = listener.Addr().String()
		s.state = "running"
		s.started = time.Now()
		s.mu.Unlock()
		return nil
	}
	if err == nil {
		err = errors.New("wireproxy stopped during startup")
	}
	if s.listener == listener {
		listener.Close()
		s.listener = nil
		s.setFailed(err.Error())
	}
	s.mu.Unlock()
	cancel()
	<-done
	return err
}

func (s *Supervisor) startLocked(ctx context.Context) error {
	if s.cmd != nil || s.listener != nil {
		return errors.New("wireproxy is already running")
	}
	s.started = time.Time{}
	if err := ctx.Err(); err != nil {
		s.setFailed("wireproxy start was canceled")
		return err
	}
	binary, err := FindBinary(s.Binary)
	if err != nil {
		s.setFailed(err.Error())
		return err
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err == nil && listener.Addr().String() == s.backend {
		reserved := listener
		listener, err = net.Listen("tcp4", "127.0.0.1:0")
		reserved.Close()
	}
	if err != nil {
		s.setFailed("failed opening WireGuard listener")
		return errors.New(s.lastErr)
	}
	// The process outlives its HTTP startup request.
	runCtx, cancel := context.WithCancel(context.Background())
	cmd := childprocess.Command(runCtx, binary, "-c", s.ConfigPath)
	// With nil Stdout and Stderr, os/exec discards child output.
	if err := cmd.Start(); err != nil {
		cancel()
		listener.Close()
		s.setFailed("failed starting wireproxy")
		return errors.New(s.lastErr)
	}
	s.cmd = cmd
	s.cancel = cancel
	done := make(chan struct{})
	s.done = done
	s.state = "starting"
	s.listener = listener
	s.publicEndpoint = ""
	s.lastErr = ""
	go s.serve(runCtx, listener, cmd.Process.Pid)

	go func() {
		_ = cmd.Wait()
		cancel()
		s.mu.Lock()
		s.publicEndpoint = ""
		s.cmd = nil
		s.cancel = nil
		s.done = nil
		if s.state == "stopping" {
			s.state = "stopped"
		} else if s.state != "failed" {
			s.setFailed("wireproxy exited unexpectedly")
		}
		close(done)
		s.mu.Unlock()
	}()
	return nil
}

// Keep the advertised port bound until retirement, even if wireproxy exits
// between browser status polls. A stale proxy then only sees closed sessions.
func (s *Supervisor) serve(ctx context.Context, listener net.Listener, pid int) {
	slots := make(chan struct{}, 128)
	for {
		client, err := listener.Accept()
		if err != nil {
			return
		}
		s.mu.Lock()
		ready := s.listener == listener && s.state == "running"
		s.mu.Unlock()
		if !ready || ctx.Err() != nil {
			client.Close()
			continue
		}
		select {
		case slots <- struct{}{}:
		default:
			client.Close()
			continue
		}
		go func() {
			defer func() { <-slots }()
			defer client.Close()
			dialer := net.Dialer{Timeout: time.Second}
			backend, err := dialer.DialContext(ctx, "tcp4", s.backend)
			if err != nil {
				return
			}
			defer backend.Close()
			// Check ownership after connect and before forwarding credentials.
			if (runtime.GOOS == "linux" && !ownsListener(ctx, pid, s.backend)) || ctx.Err() != nil {
				return
			}
			socks5.Relay(client, backend, 5*time.Minute)
		}()
	}
}

func (s *Supervisor) waitReady(ctx context.Context, pid int, done <-chan struct{}) error {
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for {
		if s.probe(ctx, pid) {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("wireproxy listener startup: %w", ctx.Err())
		case <-done:
			return errors.New("wireproxy exited during startup")
		case <-ticker.C:
		}
	}
}

func (s *Supervisor) probe(ctx context.Context, pid int) bool {
	if !ownsListener(ctx, pid, s.backend) {
		return false
	}
	dialer := net.Dialer{Timeout: 200 * time.Millisecond}
	conn, err := dialer.DialContext(ctx, "tcp4", s.backend)
	if err != nil {
		return false
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(200 * time.Millisecond))
	if _, err := conn.Write([]byte{5, 1, 2}); err != nil {
		return false
	}
	var reply [2]byte
	_, err = io.ReadFull(conn, reply[:])
	return err == nil && reply == [2]byte{5, 2}
}

func (s *Supervisor) Stop(ctx context.Context) error {
	s.mu.Lock()
	if s.listener != nil {
		s.listener.Close()
		s.listener = nil
	}
	s.publicEndpoint = ""
	cmd := s.cmd
	cancel := s.cancel
	done := s.done
	if cmd == nil || cmd.Process == nil || done == nil {
		if s.state != "failed" {
			s.state = "stopped"
		}
		s.mu.Unlock()
		return nil
	}
	s.state = "stopping"
	s.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	_ = cmd.Process.Kill()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

type Status struct {
	Endpoint  string    `json:"endpoint,omitempty"`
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
	return Status{Endpoint: s.publicEndpoint, State: s.state, LastError: s.lastErr, StartedAt: s.started}
}

var ErrBinaryUnavailable = errors.New("wireproxy binary is unavailable")

func FindBinary(binary string) (string, error) {
	if binary == "" {
		binary = "wireproxy"
	}
	path, err := exec.LookPath(binary)
	if err != nil {
		return "", ErrBinaryUnavailable
	}
	return path, nil
}

func (s *Supervisor) setFailed(message string) {
	s.state = "failed"
	s.lastErr = message
}
