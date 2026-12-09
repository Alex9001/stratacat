package wireguard

import (
	"context"
	"errors"
	"io"
	"net"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"brandbrowser/tools/vpn-bridge/internal/socks5"
)

type mockBackend struct{ stats PeerStats }

func (b *mockBackend) Stats() (PeerStats, error) { return b.stats, nil }
func (b *mockBackend) DialContext(context.Context, string, string) (net.Conn, error) {
	panic("unexpected network call")
}
func (b *mockBackend) Close() {}

// Advance the same observation function as the watchdog without wall-clock
// sleeps, UDP peers, or a privileged interface.
func TestWatchdogTransitions(t *testing.T) {
	now := time.Now()
	b := &mockBackend{}
	s := &Supervisor{backend: b, opts: Options{HandshakeTimeout: time.Second, StallTimeout: 10 * time.Second}, proxy: socks5.NewServer(socks5.Config{StartTripped: true}), status: Status{State: "starting"}, deadline: now}
	check := func(state, reason string) {
		t.Helper()
		if s.status.State != state || s.status.ReasonCode != reason || s.proxy.KillSwitchTripped() != (state != "running") {
			t.Fatalf("gate mismatch: %+v", s.status)
		}
	}
	s.observe(now, b.stats, nil)
	check("blocked", "wg_handshake_timeout")
	b.stats = PeerStats{Handshake: now, RX: 32}
	s.observe(now, b.stats, nil)
	check("running", "")
	now = now.Add(5 * time.Second)
	s.observe(now, b.stats, nil)
	check("running", "")
	s.activity()
	s.observe(now, b.stats, nil)
	s.observe(s.pendingSince.Add(9*time.Second), b.stats, nil)
	check("running", "")
	b.stats.RX++
	now = s.pendingSince.Add(10 * time.Second)
	s.observe(now, b.stats, nil)
	check("running", "")
	s.observe(now, b.stats, nil)
	check("running", "")
	s.activity()
	s.observe(now, b.stats, nil)
	now = s.pendingSince.Add(10 * time.Second)
	s.observe(now, b.stats, nil)
	check("blocked", "wg_peer_unreachable")
	s.observe(now, b.stats, nil)
	check("blocked", "wg_peer_unreachable")
	b.stats.RX++
	s.observe(now, b.stats, nil)
	check("running", "")
	s.observe(b.stats.Handshake.Add(186*time.Second), b.stats, nil)
	check("blocked", "wg_handshake_expired")
}

func TestReverifyWaitsForNewEvidence(t *testing.T) {
	for _, mode := range []string{"rx", "handshake", "timeout"} {
		t.Run(mode, func(t *testing.T) {
			b := &mockBackend{PeerStats{Handshake: time.Now(), RX: 30}}
			s := &Supervisor{backend: b, opts: Options{HandshakeTimeout: time.Second}, proxy: socks5.NewServer(socks5.Config{}), status: Status{State: "running"}}
			done := make(chan error, 1)
			go func() { done <- s.Reverify(context.Background()) }()
			deadline := time.Now().Add(time.Second)
			for s.Status().ReasonCode != "handshaking" && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
			if !s.proxy.KillSwitchTripped() {
				t.Fatal("reverify did not trip")
			}
			s.mu.Lock()
			now := time.Now()
			s.observe(now, b.stats, nil)
			if !s.proxy.KillSwitchTripped() {
				t.Error("stale evidence opened gate")
			}
			switch mode {
			case "rx":
				b.stats.RX++
			case "handshake":
				b.stats.Handshake = b.stats.Handshake.Add(time.Nanosecond)
			case "timeout":
				now = s.deadline
			}
			s.observe(now, b.stats, nil)
			s.mu.Unlock()
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			status := s.Status()
			if mode == "timeout" {
				if status.ReasonCode != "wg_peer_unreachable" || !s.proxy.KillSwitchTripped() {
					t.Fatal(status)
				}
			} else if status.State != "running" || s.proxy.KillSwitchTripped() {
				t.Fatal(status)
			}
		})
	}
}

func (b *mockBackend) RequestHandshake() error { return nil }

type lifecycleBackend struct {
	stats    atomic.Value
	requests chan struct{}
	closed   atomic.Bool
}

func (b *lifecycleBackend) Stats() (PeerStats, error) { return b.stats.Load().(PeerStats), nil }
func (b *lifecycleBackend) RequestHandshake() error   { b.requests <- struct{}{}; return nil }
func (b *lifecycleBackend) DialContext(context.Context, string, string) (net.Conn, error) {
	return nil, errors.New("unreachable")
}
func (b *lifecycleBackend) Close() { b.closed.Store(true) }

type pipeListener struct {
	conns  chan net.Conn
	closed chan struct{}
}

func (l *pipeListener) Accept() (net.Conn, error) {
	select {
	case conn := <-l.conns:
		return conn, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}
func (l *pipeListener) Addr() net.Addr { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)} }
func (l *pipeListener) Close() error {
	select {
	case <-l.closed:
	default:
		close(l.closed)
	}
	return nil
}

func TestSupervisorLifecycle(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cfg, err := Parse([]byte(validConfigText()))
		if err != nil {
			t.Fatal(err)
		}
		b := &lifecycleBackend{requests: make(chan struct{}, 8)}
		b.stats.Store(PeerStats{})
		listener := &pipeListener{conns: make(chan net.Conn), closed: make(chan struct{})}
		opts := Options{Backend: b, Tick: time.Second, HandshakeTimeout: 10 * time.Second, StallTimeout: 5 * time.Second}
		s, err := start(context.Background(), cfg, "u", "p", opts, func(string, string) (net.Listener, error) { return listener, nil })
		if err != nil {
			t.Fatal(err)
		}
		defer s.Stop(context.Background())
		check := func(state, reason string) {
			t.Helper()
			synctest.Wait()
			status := s.Status()
			if status.State != state || status.ReasonCode != reason || s.proxy.KillSwitchTripped() != (state != "running") {
				t.Fatalf("status %+v, want %s %s", status, state, reason)
			}
		}
		check("starting", "handshaking")
		hs := time.Now().Truncate(time.Second)
		b.stats.Store(PeerStats{Handshake: hs})
		time.Sleep(opts.Tick)
		check("running", "")
		conn, client := net.Pipe()
		defer conn.Close()
		listener.conns <- client
		exchange := func(request []byte, size int, want byte) {
			t.Helper()
			if _, err := conn.Write(request); err != nil {
				t.Fatal(err)
			}
			reply := make([]byte, size)
			if _, err := io.ReadFull(conn, reply); err != nil || reply[1] != want {
				t.Fatalf("SOCKS reply %x, %v", reply, err)
			}
		}
		exchange([]byte{5, 1, 2}, 2, 2)
		exchange([]byte{1, 1, 'u', 1, 'p'}, 2, 0)
		exchange([]byte{5, 1, 0, 1, 1, 1, 1, 1, 0, 80}, 10, 1)
		time.Sleep(opts.Tick + opts.StallTimeout)
		check("blocked", "wg_peer_unreachable")

		done := make(chan error, 1)
		go func() { done <- s.Reverify(context.Background()) }()
		<-b.requests
		short, cancel := context.WithTimeout(context.Background(), time.Millisecond)
		defer cancel()
		if err := s.Reverify(short); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatal(err)
		}
		check("starting", "handshaking")
		select {
		case <-b.requests:
			t.Fatal("duplicate handshake request")
		default:
		}
		time.Sleep(5 * time.Second)
		synctest.Wait()
		select {
		case <-b.requests:
		default:
			t.Fatal("missing handshake retry after rate limit")
		}
		b.stats.Store(PeerStats{Handshake: hs.Add(time.Nanosecond)})
		time.Sleep(opts.Tick)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		check("running", "")

		short, cancel = context.WithTimeout(context.Background(), time.Millisecond)
		defer cancel()
		if err := s.Reverify(short); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatal(err)
		}
		check("starting", "handshaking")
		time.Sleep(opts.HandshakeTimeout + opts.Tick)
		check("blocked", "wg_peer_unreachable")
		if err := s.Stop(context.Background()); err != nil {
			t.Fatal(err)
		}
		check("stopped", "")
		if !b.closed.Load() {
			t.Fatal("backend still open")
		}
	})
}

func TestParsePeerStats(t *testing.T) {
	const sec = "last_handshake_time_sec=123\n"
	const nsec = "last_handshake_time_nsec=987654321\n"
	const rx = "rx_bytes=456\n"
	got, err := parsePeerStats(nsec + rx + sec)
	if err != nil || !got.Handshake.Equal(time.Unix(123, 987654321)) || got.RX != 456 {
		t.Fatal(got, err)
	}
	for _, text := range []string{sec + rx, nsec + rx, sec + nsec, sec + rx + "last_handshake_time_nsec=1000000000"} {
		if _, err := parsePeerStats(text); err == nil {
			t.Fatalf("accepted %q", text)
		}
	}
	got, err = parsePeerStats("last_handshake_time_sec=0\nlast_handshake_time_nsec=0\n" + rx)
	if err != nil || !got.Handshake.IsZero() {
		t.Fatal(got, err)
	}
}
