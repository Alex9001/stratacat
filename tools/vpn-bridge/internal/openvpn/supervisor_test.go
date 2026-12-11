package openvpn

import (
	"bytes"
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"
)

type managementRunner struct {
	recordingRunner
	state     chan func(bool)
	reconnect chan struct{}
}

func (r *managementRunner) RunOpenVPN(ctx context.Context, _ Command, state func(bool), reconnect <-chan struct{}) error {
	r.state <- state
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-reconnect:
			r.reconnect <- struct{}{}
		}
	}
}

type gateLog struct{ bytes.Buffer }

func (*gateLog) Close() error { return nil }

func TestBuildNetnsPlanDefaultNamespace(t *testing.T) {
	names := make(map[string]bool)
	for _, path := range []string{"vpn.profile.1.ovpn", "vpn.profile.2.ovpn"} {
		plan, err := BuildNetnsPlan(path, NetnsOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if !validNamespace(plan.Namespace) || names[plan.Namespace] {
			t.Fatalf("invalid or duplicate default namespace %q", plan.Namespace)
		}
		names[plan.Namespace] = true
	}
}

func TestSupervisorNamespaceOwnershipAfterExit(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	plan, err := BuildNetnsPlan("client.ovpn", NetnsOptions{Namespace: "owned", HostInterface: "eth0"})
	if err != nil {
		t.Fatal(err)
	}
	runner := &recordingRunner{block: make(chan struct{}), failAt: len(plan.Setup) + 1}
	s, err := NewSupervisor(plan, SupervisorOptions{Runner: runner, SkipPreflight: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer s.Stop(ctx)
	if !s.OwnsNamespace("owned") || s.OwnsNamespace("other") {
		t.Fatal("running supervisor should own its namespace only")
	}
	done := s.Done()
	close(runner.block)
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if !s.OwnsNamespace("owned") {
		t.Fatal("failed rollback released namespace")
	}
	if err := s.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	if s.OwnsNamespace("owned") {
		t.Fatal("successful rollback retained namespace")
	}
}

func TestSupervisorReverify(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := &managementRunner{state: make(chan func(bool), 1), reconnect: make(chan struct{}, 4)}
		var gate gateLog
		s, err := NewSupervisor(&LaunchPlan{}, SupervisorOptions{
			SkipPreflight: true, Runner: r,
			StartProxy: func(ctx context.Context) (*ProxyProcess, error) {
				return &ProxyProcess{Control: &gate, Wait: func() error { <-ctx.Done(); return ctx.Err() }}, nil
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		ctx := context.Background()
		if err := s.Start(ctx); err != nil {
			t.Fatal(err)
		}
		defer s.Stop(ctx)
		state := <-r.state
		check := func(wantState, reason string) {
			t.Helper()
			if got := s.Status(); got.State != wantState || got.ReasonCode != reason {
				t.Fatalf("status = %+v, want %s %s", got, wantState, reason)
			}
		}
		reverify := func(ctx context.Context) <-chan error {
			done := make(chan error, 1)
			go func() { done <- s.Reverify(ctx) }()
			return done
		}
		for range 4 {
			state(false)
			check("starting", "handshaking")
		}
		if gate.String() != "KKKK" {
			t.Fatalf("startup gate commands %q", gate.String())
		}
		time.Sleep(10 * time.Second)
		synctest.Wait()
		check("blocked", "ovpn_reconnecting")
		state(true)
		check("running", "")

		wait := reverify(ctx)
		<-r.reconnect
		state(true) // The old management state can still be delivered.
		check("blocked", "ovpn_reconnecting")
		state(false)
		state(true)
		if err := <-wait; err != nil {
			t.Fatal(err)
		}
		check("running", "")

		short, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		wait = reverify(short)
		<-r.reconnect
		if err := <-wait; !errors.Is(err, context.DeadlineExceeded) {
			t.Fatal(err)
		}
		// No caller remains to clean up this attempt.
		time.Sleep(10 * time.Second)
		synctest.Wait()
		check("blocked", "ovpn_reconnecting")
		if s.verify != nil {
			t.Fatal("expired verification retained")
		}
		// Even a late CONNECTED with no intervening down notification recovers.
		state(true)
		check("running", "")

		wait = reverify(ctx)
		<-r.reconnect
		short, cancel = context.WithTimeout(ctx, time.Second)
		defer cancel()
		if err := <-reverify(short); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatal(err)
		}
		select {
		case <-r.reconnect:
			t.Fatal("concurrent caller initiated another reconnect")
		default:
		}
		state(false)
		state(true)
		if err := <-wait; err != nil {
			t.Fatal(err)
		}
		check("running", "")
		if got := gate.String(); got != "KKKKRKKRKRKKR" {
			t.Fatal(got)
		}
	})
}
