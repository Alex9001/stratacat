package wireguard

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// The supervisor invokes the test executable with the normal wireproxy argv.
// The fixture creates its listener only after the parent releases the gate.
func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == "-c" && os.Getenv("WIREPROXY_TEST_CHILD") == "1" {
		config := os.Args[2]
		for {
			if _, err := os.Stat(config + ".ready"); err == nil {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		address, err := os.ReadFile(config)
		if err != nil {
			os.Exit(1)
		}
		listener, err := net.Listen("tcp4", string(address))
		if err != nil {
			os.Exit(1)
		}
		for {
			conn, err := listener.Accept()
			if err != nil {
				os.Exit(1)
			}
			var greeting [3]byte
			if _, err := io.ReadFull(conn, greeting[:]); err == nil && greeting == [3]byte{5, 1, 2} {
				_, _ = conn.Write([]byte{5, 2})
			}
			conn.Close()
		}
	}
	os.Exit(m.Run())
}

func TestReadinessRequiresChildListenerAndExitRevokesEndpoint(t *testing.T) {
	other, err := net.Listen("tcp4", "127.0.0.1:0")
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip(err)
	}
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	t.Setenv("WIREPROXY_TEST_CHILD", "1")
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	address := other.Addr().String()
	config := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(config, []byte(address), 0600); err != nil {
		t.Fatal(err)
	}
	s := NewSupervisor(binary, config, address)
	ctx := context.Background()
	deadline, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
	err = s.Start(deadline)
	cancel()
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected startup timeout, got %v", err)
	}
	if s.Status().State != "failed" || s.Done() != nil || s.listener != nil {
		t.Fatal("timed out startup retained its child or listener")
	}
	retryCtx, cancelRetry := context.WithTimeout(ctx, 5*time.Second)
	started := make(chan error, 1)
	go func() {
		defer close(started)
		started <- s.Start(retryCtx)
	}()
	defer func() {
		cancelRetry()
		<-started
		s.Stop(ctx)
	}()
	// The previous attempt left the supervisor failed. Wait for the new
	// child's lifetime channel before inspecting this attempt's state.
	for s.Done() == nil {
		select {
		case err := <-started:
			t.Fatalf("retry returned before the readiness gate opened: %v", err)
		case <-retryCtx.Done():
			t.Fatal(retryCtx.Err())
		case <-time.After(time.Millisecond):
		}
	}
	if s.Status().State != "starting" {
		t.Fatalf("startup state: %+v", s.Status())
	}
	done := s.Done()
	s.mu.Lock()
	child := s.cmd.Process
	s.mu.Unlock()
	if s.probe(ctx, child.Pid) {
		t.Fatal("accepted unrelated listener")
	}
	if status := s.Status(); status.State != "starting" || status.Endpoint != "" {
		t.Fatalf("before readiness: %+v", status)
	}
	other.Close()
	if err := os.WriteFile(config+".ready", nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := <-started; err != nil {
		t.Fatal(err)
	}
	status := s.Status()
	if status.State != "running" || status.Endpoint == "" || status.Endpoint == address {
		t.Fatalf("ready: %+v", status)
	}
	if err := child.Kill(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("child was not reaped")
	}
	if after := s.Status(); after.State != "failed" || after.Endpoint != "" {
		t.Fatalf("after exit: %+v", after)
	}
	if stale, err := net.Listen("tcp4", status.Endpoint); err == nil {
		stale.Close()
		t.Fatal("stale browser endpoint could be rebound")
	}
}
