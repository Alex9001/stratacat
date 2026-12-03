package wireguard

import (
	"context"
	"errors"
	"os/exec"
	"sync"
	"time"

	"brandbrowser/tools/vpn-bridge/internal/childprocess"
)

// Supervisor owns a wireproxy child process. It deliberately invokes the
// binary directly (no shell) and never logs or exposes configuration content.
type Supervisor struct {
	Binary     string
	ConfigPath string

	mu      sync.Mutex
	cmd     *exec.Cmd
	cancel  context.CancelFunc
	done    chan struct{}
	state   string
	lastErr string
	started time.Time
}

func NewSupervisor(binary, configPath string) *Supervisor {
	if binary == "" {
		binary = "wireproxy"
	}
	return &Supervisor{Binary: binary, ConfigPath: configPath, state: "stopped"}
}

func (s *Supervisor) Start(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cmd != nil {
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
	// The process outlives its HTTP startup request.
	runCtx, cancel := context.WithCancel(context.Background())
	cmd := childprocess.Command(runCtx, binary, "-c", s.ConfigPath)
	// With nil Stdout and Stderr, os/exec discards child output.
	if err := cmd.Start(); err != nil {
		cancel()
		s.setFailed("failed starting wireproxy")
		return errors.New(s.lastErr)
	}
	s.cmd = cmd
	s.cancel = cancel
	done := make(chan struct{})
	s.done = done
	s.state = "running"
	s.lastErr = ""
	s.started = time.Now()

	go func() {
		_ = cmd.Wait()
		cancel()
		s.mu.Lock()
		s.cmd = nil
		s.cancel = nil
		s.done = nil
		if s.state == "stopping" {
			s.state = "stopped"
		} else {
			s.setFailed("wireproxy exited unexpectedly")
		}
		close(done)
		s.mu.Unlock()
	}()
	return nil
}

func (s *Supervisor) Stop(ctx context.Context) error {
	s.mu.Lock()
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
	State     string    `json:"state"`
	LastError string    `json:"last_error,omitempty"`
	StartedAt time.Time `json:"started_at,omitempty"`
}

func (s *Supervisor) Status() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	return Status{State: s.state, LastError: s.lastErr, StartedAt: s.started}
}

func FindBinary(binary string) (string, error) {
	if binary == "" {
		binary = "wireproxy"
	}
	path, err := exec.LookPath(binary)
	if err != nil {
		return "", errors.New("wireproxy binary is unavailable")
	}
	return path, nil
}

func (s *Supervisor) setFailed(message string) {
	s.state = "failed"
	s.lastErr = message
}
