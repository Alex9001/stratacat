package wireguard

import (
	"context"
	"errors"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"brandbrowser/tools/vpn-bridge/internal/socks5"
	"golang.zx2c4.com/wireguard/device"
)

type Options struct {
	Backend                              Backend
	HandshakeTimeout, StallTimeout, Tick time.Duration
}

type Status struct {
	Endpoint, State, ReasonCode, LastError string
	StartedAt                              time.Time
}

// Each Supervisor owns one device and its loopback listener until Stop.
type Supervisor struct {
	mu           sync.Mutex
	opts         Options
	backend      Backend
	proxy        *socks5.Server
	listener     net.Listener
	status       Status
	shutdown     chan struct{}
	done         chan struct{}
	deadline     time.Time
	retryAt      time.Time
	hasActivity  atomic.Bool
	pendingSince time.Time
	rxSnapshot   uint64
	trippedAt    time.Time
	trippedRx    uint64
	verify       chan struct{}
	baseline     PeerStats
}

func Start(ctx context.Context, cfg *Config, username, password string, opts Options) (*Supervisor, error) {
	return start(ctx, cfg, username, password, opts, net.Listen)
}

func start(ctx context.Context, cfg *Config, username, password string, opts Options, listen func(string, string) (net.Listener, error)) (*Supervisor, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if opts.HandshakeTimeout <= 0 {
		opts.HandshakeTimeout = 10 * time.Second
	}
	if opts.StallTimeout <= 0 {
		opts.StallTimeout = 10 * time.Second
	}
	if opts.Tick <= 0 {
		opts.Tick = time.Second
	}
	b := opts.Backend
	if b == nil {
		setup, cancel := context.WithTimeout(ctx, opts.HandshakeTimeout)
		defer cancel()
		var err error
		b, err = newBackend(setup, *cfg)
		if err != nil {
			return nil, err
		}
	}
	listener, err := listen("tcp4", "127.0.0.1:0")
	if err != nil {
		b.Close()
		return nil, err
	}
	s := &Supervisor{
		backend:  b,
		opts:     opts,
		listener: listener,
		done:     make(chan struct{}),
		shutdown: make(chan struct{}),
		status:   Status{State: "starting", ReasonCode: "handshaking", Endpoint: listener.Addr().String()},
		deadline: time.Now().Add(opts.HandshakeTimeout),
	}
	s.proxy, err = socks5.New(socks5.Config{
		Username:            username,
		Password:            password,
		RequireAuth:         true,
		StartTripped:        true,
		RequireCustomDialer: true,
		DialContext:         b.DialContext,
		Resolve:             socks5.TunnelResolver(b.DialContext, cfg.Interface.DNS, cfg.HasIPv4(), cfg.HasIPv6()),
		AllowIPv4:           cfg.HasIPv4(),
		AllowIPv6:           cfg.HasIPv6(),
		OnUserActivity:      s.activity,
	})
	if err != nil {
		b.Close()
		listener.Close()
		return nil, err
	}
	go s.run()
	return s, nil
}

func (s *Supervisor) run() {
	defer close(s.done)
	exited := make(chan struct{})
	go func() { defer close(exited); _ = s.proxy.Serve(s.listener) }()
	ticker := time.NewTicker(s.opts.Tick)
	defer ticker.Stop()
	startup := time.NewTimer(s.opts.HandshakeTimeout)
	defer startup.Stop()
	poll := func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.status.State != "stopped" {
			stats, err := s.backend.Stats()
			s.observe(time.Now(), stats, err)
		}
	}
	for {
		select {
		case <-ticker.C:
			poll()
		case <-startup.C:
			poll()
		case <-s.shutdown:
			s.listener.Close()
			s.proxy.Close()
			<-exited
			s.backend.Close()
			return
		case <-exited:
			s.mu.Lock()
			if s.status.State != "stopped" {
				s.status.State = "failed"
				s.status.ReasonCode = "tunnel_unavailable"
				s.finishVerify()
			}
			s.mu.Unlock()
			s.backend.Close()
			return
		}
	}
}

func (s *Supervisor) activity() {
	s.hasActivity.Store(true)
}

// All gate transitions and their observations are serialized under mu.
func (s *Supervisor) observe(now time.Time, stats PeerStats, err error) {
	if err != nil {
		s.block(now, stats, "wg_peer_unreachable")
		return
	}
	activity := s.hasActivity.Swap(false)
	previousRX := s.rxSnapshot
	s.rxSnapshot = stats.RX
	age := now.Sub(stats.Handshake)
	switch s.status.State {
	case "starting":
		if s.verify != nil {
			fresh := stats.Handshake.After(s.baseline.Handshake) || stats.RX > s.baseline.RX
			if fresh && !stats.Handshake.IsZero() && age <= 185*time.Second {
				s.running(now)
			} else if !now.Before(s.deadline) {
				s.block(now, stats, "wg_peer_unreachable")
			} else if !now.Before(s.retryAt) {
				// wireguard-go rate limits initial requests and retries alike.
				s.retryAt = now.Add(device.RekeyTimeout)
				if err := s.backend.RequestHandshake(); err != nil {
					s.block(now, stats, "wg_peer_unreachable")
				}
			}
		} else if !stats.Handshake.IsZero() && age > 185*time.Second {
			s.block(now, stats, "wg_handshake_expired")
		} else if !stats.Handshake.IsZero() {
			s.running(now)
		} else if !now.Before(s.deadline) {
			s.block(now, stats, "wg_handshake_timeout")
		}
	case "running":
		if stats.Handshake.IsZero() || age > 185*time.Second {
			s.block(now, stats, "wg_handshake_expired")
			return
		}
		if activity && s.pendingSince.IsZero() {
			s.pendingSince = now
		}
		if !s.pendingSince.IsZero() {
			// RX since the previous tick includes replies that arrived before
			// the watchdog first observed the corresponding user activity.
			if stats.RX > previousRX {
				s.pendingSince = time.Time{}
			} else if now.Sub(s.pendingSince) >= s.opts.StallTimeout {
				s.block(now, stats, "wg_peer_unreachable")
			}
		}
	case "blocked":
		if !stats.Handshake.IsZero() && age <= 185*time.Second && (stats.Handshake.After(s.trippedAt) || age < 30*time.Second && stats.RX > s.trippedRx) {
			s.running(now)
		}
	}
}

func (s *Supervisor) finishVerify() {
	if s.verify != nil {
		close(s.verify)
		s.verify = nil
	}
}
func (s *Supervisor) running(now time.Time) {
	s.proxy.ResetKillSwitch()
	s.pendingSince = time.Time{}
	s.status.State, s.status.ReasonCode = "running", ""
	if s.status.StartedAt.IsZero() {
		s.status.StartedAt = now
	}
	s.finishVerify()
}
func (s *Supervisor) block(now time.Time, stats PeerStats, reason string) {
	s.proxy.TripKillSwitch()
	if s.status.State != "blocked" {
		s.trippedAt, s.trippedRx = now, stats.RX
	}
	s.status.State, s.status.ReasonCode = "blocked", reason
	s.pendingSince = time.Time{}
	s.finishVerify()
}

func (s *Supervisor) Reverify(ctx context.Context) error {
	s.mu.Lock()
	if s.status.State == "failed" || s.status.State == "stopped" {
		s.mu.Unlock()
		return errors.New("WireGuard tunnel unavailable")
	}
	if s.verify == nil {
		s.proxy.TripKillSwitch()
		stats, err := s.backend.Stats()
		if err != nil {
			s.block(time.Now(), stats, "wg_peer_unreachable")
			s.mu.Unlock()
			return nil
		}
		// Prompt an idle peer to produce fresh authenticated evidence.
		if err := s.backend.RequestHandshake(); err != nil {
			s.block(time.Now(), stats, "wg_peer_unreachable")
			s.mu.Unlock()
			return nil
		}
		s.baseline = stats
		now := time.Now()
		s.retryAt = now.Add(device.RekeyTimeout)
		s.deadline = now.Add(s.opts.HandshakeTimeout)
		s.status.State, s.status.ReasonCode = "starting", "handshaking"
		s.verify = make(chan struct{})
	}
	wait := s.verify
	s.mu.Unlock()
	select {
	case <-wait:
	case <-ctx.Done():
	}
	return ctx.Err()
}
func (s *Supervisor) Stop(ctx context.Context) error {
	s.mu.Lock()
	if s.status.State != "stopped" {
		s.status.State, s.status.ReasonCode = "stopped", ""
		s.proxy.TripKillSwitch()
		s.finishVerify()
		close(s.shutdown)
	}
	s.mu.Unlock()
	select {
	case <-s.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
func (s *Supervisor) Status() Status        { s.mu.Lock(); defer s.mu.Unlock(); return s.status }
func (s *Supervisor) Done() <-chan struct{} { return s.done }
