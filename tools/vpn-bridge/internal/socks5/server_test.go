package socks5

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type echoDialer struct{}

func (echoDialer) DialContext(context.Context, string, string) (net.Conn, error) {
	client, upstream := net.Pipe()
	go func() {
		defer upstream.Close()
		_, _ = io.Copy(upstream, upstream)
	}()
	return client, nil
}

type pipeListener struct {
	incoming chan net.Conn
	closed   chan struct{}
	once     sync.Once
}

func (l *pipeListener) Accept() (net.Conn, error) {
	select {
	case conn := <-l.incoming:
		return conn, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}

func (l *pipeListener) Close() error {
	l.once.Do(func() { close(l.closed) })
	return nil
}

func (l *pipeListener) Addr() net.Addr {
	return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)}
}

func (l *pipeListener) dial(t *testing.T) net.Conn {
	t.Helper()
	client, server := net.Pipe()
	select {
	case l.incoming <- server:
		t.Cleanup(func() { _ = client.Close() })
		_ = client.SetWriteDeadline(time.Now().Add(2 * time.Second))
		return client
	case <-time.After(2 * time.Second):
		client.Close()
		server.Close()
		t.Fatal("listener did not accept the test connection")
		return nil
	}
}

func startSOCKSServer(t *testing.T, cfg Config) (*Server, *pipeListener) {
	t.Helper()
	listener := &pipeListener{incoming: make(chan net.Conn), closed: make(chan struct{})}
	server := NewServer(cfg)
	serveDone := make(chan error, 1)
	go func() { serveDone <- server.Serve(listener) }()
	t.Cleanup(func() {
		_ = server.Close()
		select {
		case err := <-serveDone:
			if err != nil {
				t.Errorf("Serve failed: %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Error("SOCKS server did not stop")
		}
	})
	return server, listener
}

func socksHandshake(t *testing.T, conn net.Conn, username, password string, useAuth bool) {
	t.Helper()
	method := byte(methodNoAuth)
	if useAuth {
		method = methodUserPassword
	}
	writeAll(t, conn, []byte{Version, 1, method})
	response := readExactly(t, conn, 2)
	if response[0] != Version || response[1] != method {
		t.Fatalf("unexpected method response %x", response)
	}
	if useAuth {
		if len(username) > 255 || len(password) > 255 {
			t.Fatal("test credential too long")
		}
		message := []byte{1, byte(len(username))}
		message = append(message, username...)
		message = append(message, byte(len(password)))
		message = append(message, password...)
		writeAll(t, conn, message)
		authResponse := readExactly(t, conn, 2)
		if authResponse[1] != 0 {
			t.Fatalf("authentication failed with status %x", authResponse)
		}
	}
}

func socksConnectIPv4(t *testing.T, conn net.Conn, ip [4]byte, port int) []byte {
	t.Helper()
	request := []byte{Version, cmdConnect, 0, atypIPv4, ip[0], ip[1], ip[2], ip[3], byte(port >> 8), byte(port)}
	writeAll(t, conn, request)
	head := readExactly(t, conn, 4)
	if head[3] == atypIPv4 {
		return append(head, readExactly(t, conn, 6)...)
	}
	if head[3] == atypIPv6 {
		return append(head, readExactly(t, conn, 18)...)
	}
	t.Fatalf("unexpected reply address type %x", head[3])
	return nil
}

func socksConnectDomain(t *testing.T, conn net.Conn, domain string, port int) []byte {
	t.Helper()
	request := []byte{Version, cmdConnect, 0, atypDomain, byte(len(domain))}
	request = append(request, domain...)
	request = append(request, byte(port>>8), byte(port))
	writeAll(t, conn, request)
	head := readExactly(t, conn, 4)
	if head[3] == atypIPv4 {
		return append(head, readExactly(t, conn, 6)...)
	}
	if head[3] == atypIPv6 {
		return append(head, readExactly(t, conn, 18)...)
	}
	t.Fatalf("unexpected reply address type %x", head[3])
	return nil
}

func writeAll(t *testing.T, conn net.Conn, data []byte) {
	t.Helper()
	if _, err := conn.Write(data); err != nil {
		t.Fatalf("write failed: %v", err)
	}
}

func readExactly(t *testing.T, conn net.Conn, n int) []byte {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, n)
	if _, err := io.ReadFull(conn, buf); err != nil {
		t.Fatalf("read failed: %v", err)
	}
	_ = conn.SetReadDeadline(time.Time{})
	return buf
}

func TestSOCKS5ConnectIPv4AndRelay(t *testing.T) {
	_, socksListener := startSOCKSServer(t, Config{Dialer: echoDialer{}})

	conn := socksListener.dial(t)
	socksHandshake(t, conn, "", "", false)
	reply := socksConnectIPv4(t, conn, [4]byte{127, 0, 0, 1}, 8080)
	if reply[1] != repSucceeded {
		t.Fatalf("CONNECT reply = %x, want success", reply[1])
	}
	writeAll(t, conn, []byte("ping"))
	if got := string(readExactly(t, conn, 4)); got != "ping" {
		t.Fatalf("echo read %q, want ping", got)
	}
}

func TestSOCKS5UsernamePasswordAuthentication(t *testing.T) {
	_, socksListener := startSOCKSServer(t, Config{Dialer: echoDialer{}, Username: "alice", Password: "correct horse"})

	conn := socksListener.dial(t)
	socksHandshake(t, conn, "alice", "correct horse", true)
	reply := socksConnectIPv4(t, conn, [4]byte{127, 0, 0, 1}, 8080)
	if reply[1] != repSucceeded {
		t.Fatalf("CONNECT reply = %x, want success", reply[1])
	}
}

func TestSOCKS5RejectsBadPassword(t *testing.T) {
	_, socksListener := startSOCKSServer(t, Config{Username: "alice", Password: "correct horse"})
	conn := socksListener.dial(t)
	writeAll(t, conn, []byte{Version, 1, methodUserPassword})
	if response := readExactly(t, conn, 2); response[1] != methodUserPassword {
		t.Fatalf("unexpected method response %x", response)
	}
	writeAll(t, conn, []byte{1, 5, 'a', 'l', 'i', 'c', 'e', 4, 'w', 'r', 'o', 'n'})
	response := readExactly(t, conn, 2)
	if response[1] == 0 {
		t.Fatal("bad password unexpectedly authenticated")
	}
}

func TestSOCKS5RejectsNoAuthWhenCredentialsRequired(t *testing.T) {
	_, socksListener := startSOCKSServer(t, Config{Username: "alice", Password: "secret"})
	conn := socksListener.dial(t)
	writeAll(t, conn, []byte{Version, 1, methodNoAuth})
	response := readExactly(t, conn, 2)
	if response[1] != methodNone {
		t.Fatalf("method response = %x, want no acceptable methods", response[1])
	}
}

type recordingDialer struct {
	mu      sync.Mutex
	address string
}

func (d *recordingDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	d.mu.Lock()
	d.address = address
	d.mu.Unlock()
	left, right := net.Pipe()
	go func() {
		<-ctx.Done()
		right.Close()
	}()
	return left, nil
}

func (d *recordingDialer) Address() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.address
}

func TestSOCKS5DomainNameIsPassedToDialerForRemoteResolution(t *testing.T) {
	dialer := &recordingDialer{}
	_, socksListener := startSOCKSServer(t, Config{Dialer: dialer})
	conn := socksListener.dial(t)
	socksHandshake(t, conn, "", "", false)
	reply := socksConnectDomain(t, conn, "example.com", 443)
	if reply[1] != repSucceeded {
		t.Fatalf("CONNECT reply = %x, want success", reply[1])
	}
	if got := dialer.Address(); got != "example.com:443" {
		t.Fatalf("dialer address = %q, want example.com:443", got)
	}
}

func TestSOCKS5IPv6Address(t *testing.T) {
	dialer := &recordingDialer{}
	_, socksListener := startSOCKSServer(t, Config{Dialer: dialer})
	conn := socksListener.dial(t)
	socksHandshake(t, conn, "", "", false)
	request := []byte{Version, cmdConnect, 0, atypIPv6}
	request = append(request, net.ParseIP("2001:db8::1").To16()...)
	port := make([]byte, 2)
	binary.BigEndian.PutUint16(port, 443)
	request = append(request, port...)
	writeAll(t, conn, request)
	head := readExactly(t, conn, 4)
	if head[1] != repSucceeded {
		t.Fatalf("CONNECT reply = %x, want success", head[1])
	}
	// Consume the bound address portion.
	if head[3] == atypIPv4 {
		_ = readExactly(t, conn, 6)
	} else {
		_ = readExactly(t, conn, 18)
	}
	if got := dialer.Address(); got != "[2001:db8::1]:443" {
		t.Fatalf("dialer address = %q", got)
	}
}

func TestSOCKS5RejectsUnsupportedCommand(t *testing.T) {
	_, socksListener := startSOCKSServer(t, Config{})
	conn := socksListener.dial(t)
	socksHandshake(t, conn, "", "", false)
	writeAll(t, conn, []byte{Version, 0x02, 0, atypIPv4})
	head := readExactly(t, conn, 4)
	if head[1] != repCommandUnsupported {
		t.Fatalf("reply = %x, want command unsupported", head[1])
	}
}

func TestSOCKS5RejectsInvalidDomain(t *testing.T) {
	_, socksListener := startSOCKSServer(t, Config{})
	conn := socksListener.dial(t)
	socksHandshake(t, conn, "", "", false)
	domain := "bad..example"
	request := []byte{Version, cmdConnect, 0, atypDomain, byte(len(domain))}
	request = append(request, domain...)
	writeAll(t, conn, request)
	head := readExactly(t, conn, 4)
	if head[1] != repAddressUnsupported {
		t.Fatalf("reply = %x, want address unsupported", head[1])
	}
}

func TestKillSwitchRejectsNewAndClosesActiveConnections(t *testing.T) {
	server, socksListener := startSOCKSServer(t, Config{Dialer: echoDialer{}})

	active := socksListener.dial(t)
	socksHandshake(t, active, "", "", false)
	if reply := socksConnectIPv4(t, active, [4]byte{127, 0, 0, 1}, 8080); reply[1] != repSucceeded {
		t.Fatalf("CONNECT reply = %x", reply[1])
	}

	server.TripKillSwitch()
	if !server.KillSwitchTripped() {
		t.Fatal("kill switch state not visible")
	}
	_ = active.SetReadDeadline(time.Now().Add(time.Second))
	buf := make([]byte, 1)
	_, err := active.Read(buf)
	if !errors.Is(err, io.EOF) {
		t.Fatalf("active connection did not close: %v", err)
	}

	fresh := socksListener.dial(t)
	_ = fresh.SetReadDeadline(time.Now().Add(time.Second))
	_, err = fresh.Read(buf)
	if !errors.Is(err, io.EOF) {
		t.Fatalf("new connection did not close: %v", err)
	}
}

type blockingDialer struct {
	started chan struct{}
	stopped chan struct{}
}

func (d *blockingDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	close(d.started)
	<-ctx.Done()
	close(d.stopped)
	return nil, fmt.Errorf("dial canceled: %w", ctx.Err())
}

func TestKillSwitchCancelsInProgressDial(t *testing.T) {
	dialer := &blockingDialer{started: make(chan struct{}), stopped: make(chan struct{})}
	server, socksListener := startSOCKSServer(t, Config{Dialer: dialer, DialTimeout: time.Minute})
	conn := socksListener.dial(t)
	socksHandshake(t, conn, "", "", false)
	echoPort := 443
	request := []byte{Version, cmdConnect, 0, atypIPv4, 10, 0, 0, 1, byte(echoPort >> 8), byte(echoPort)}
	writeAll(t, conn, request)
	select {
	case <-dialer.started:
	case <-time.After(time.Second):
		t.Fatal("dial did not start")
	}
	server.TripKillSwitch()
	server.ResetKillSwitch()
	select {
	case <-dialer.stopped:
	case <-time.After(time.Second):
		t.Fatal("reset restored a dial canceled by the kill switch")
	}
	_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	_, err := conn.Read(make([]byte, 1))
	if !errors.Is(err, io.EOF) {
		t.Fatalf("in-progress connection did not close: %v", err)
	}
}

func TestCloseCancelsInProgressDial(t *testing.T) {
	dialer := &blockingDialer{started: make(chan struct{}), stopped: make(chan struct{})}
	server, listener := startSOCKSServer(t, Config{Dialer: dialer})
	conn := listener.dial(t)
	socksHandshake(t, conn, "", "", false)
	writeAll(t, conn, []byte{Version, cmdConnect, 0, atypIPv4, 10, 0, 0, 1, 1, 187})
	select {
	case <-dialer.started:
	case <-time.After(time.Second):
		t.Fatal("dial did not start")
	}
	closed := make(chan struct{})
	go func() {
		_ = server.Close()
		close(closed)
	}()
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("server shutdown waited on the dial")
	}
	<-dialer.stopped
}

func TestSessionLimitAndRelayIdleTimeout(t *testing.T) {
	_, listener := startSOCKSServer(t, Config{Dialer: echoDialer{}, MaxSessions: 1, IdleTimeout: 150 * time.Millisecond})
	first := listener.dial(t)
	socksHandshake(t, first, "", "", false)
	excess := listener.dial(t)
	_ = excess.SetReadDeadline(time.Now().Add(time.Second))
	var one [1]byte
	if _, err := excess.Read(one[:]); !errors.Is(err, io.EOF) {
		t.Fatalf("excess session: %v", err)
	}
	socksConnectIPv4(t, first, [4]byte{127, 0, 0, 1}, 80)
	for i := 0; i < 4; i++ {
		time.Sleep(50 * time.Millisecond)
		writeAll(t, first, []byte("x"))
		readExactly(t, first, 1)
	}
	_ = first.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := first.Read(one[:]); !errors.Is(err, io.EOF) {
		t.Fatalf("idle relay: %v", err)
	}
}

func TestHardenedConnectPolicy(t *testing.T) {
	if _, err := New(Config{RequireCustomDialer: true}); err == nil {
		t.Fatal("accepted host dialer fallback")
	}
	for _, ip := range []string{"127.1.2.3", "::1", "::ffff:192.168.1.2", "100.67.5.2", "64:ff9b::a00:1", "fe80::1%tun0", "0.0.3.1", "ff01::1"} {
		if !IsBlockedDestinationAddr(netip.MustParseAddr(ip)) {
			t.Errorf("allowed %s", ip)
		}
	}
	for _, host := range []string{"", "single", "x.local", "LOCALHOST.", "localhost..", "a.local..", "x.localhost", "x.INTERNAL.", "in-addr.arpa"} {
		if !IsBlockedDestinationHost(host) {
			t.Errorf("allowed %s", host)
		}
	}
	for _, tt := range []struct {
		host  string
		ips   []string
		reply byte
	}{
		{"name.example", []string{"1.1.1.1", "::ffff:10.1.2.3"}, repConnectionNotAllowed},
		{"name.example", []string{"2606:4700::1111"}, repNetworkUnreachable},
		{"name.example", nil, repNetworkUnreachable},
		{"x.local", nil, repConnectionNotAllowed},
		{"name.example", []string{"1.1.1.1"}, repSucceeded},
	} {
		dialer := &recordingDialer{}
		calls := atomic.Int32{}
		_, listener := startSOCKSServer(t, Config{RequireCustomDialer: true, AllowIPv4: true, DialContext: dialer.DialContext, Resolve: func(context.Context, string) ([]netip.Addr, error) {
			if calls.Add(1) != 1 {
				return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
			}
			var ret []netip.Addr
			for _, s := range tt.ips {
				ret = append(ret, netip.MustParseAddr(s))
			}
			return ret, nil
		}})
		c := listener.dial(t)
		socksHandshake(t, c, "", "", false)
		if got := socksConnectDomain(t, c, tt.host, 443)[1]; got != tt.reply {
			t.Fatalf("%s %v: %d", tt.host, tt.ips, got)
		}
		if tt.reply == repSucceeded && (dialer.Address() != "1.1.1.1:443" || calls.Load() != 1) {
			t.Fatal("destination was not pinned")
		}
		if tt.reply != repSucceeded && dialer.Address() != "" {
			t.Fatal("rejected destination reached dialer")
		}
	}
}

func TestHardenedLiteralsAndActivity(t *testing.T) {
	var calls atomic.Int32
	_, listener := startSOCKSServer(t, Config{RequireCustomDialer: true, DialContext: echoDialer{}.DialContext, AllowIPv4: true, OnUserActivity: func() { calls.Add(1) }})
	for _, ip := range []string{"127.0.0.1", "10.0.0.1", "::ffff:192.168.1.3", "2606:4700::1", "8.8.8.8"} {
		c := listener.dial(t)
		socksHandshake(t, c, "", "", false)
		addr := netip.MustParseAddr(ip)
		typ := byte(atypIPv4)
		if addr.Is6() {
			typ = atypIPv6
		}
		req := append([]byte{Version, cmdConnect, 0, typ}, addr.AsSlice()...)
		writeAll(t, c, append(req, 0, 53))
		got := readExactly(t, c, 10)[1]
		want := byte(repConnectionNotAllowed)
		if ip == "2606:4700::1" {
			want = repNetworkUnreachable
		}
		if ip == "8.8.8.8" {
			want = repSucceeded
		}
		if got != want {
			t.Fatalf("%s reply %d, want %d", ip, got, want)
		}
		if got == repSucceeded {
			writeAll(t, c, []byte("x"))
			readExactly(t, c, 1)
		}
	}
	if calls.Load() != 2 {
		t.Fatalf("user activity calls = %d", calls.Load())
	}
}
