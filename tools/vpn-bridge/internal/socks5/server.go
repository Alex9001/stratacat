// Package socks5 implements the CONNECT subset of RFC 1928 with optional
// RFC 1929 username/password authentication.
package socks5

import (
	"context"
	"crypto/subtle"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	Version = 5

	cmdConnect = 0x01

	atypIPv4   = 0x01
	atypDomain = 0x03
	atypIPv6   = 0x04

	methodNoAuth       = 0x00
	methodUserPassword = 0x02
	methodNone         = 0xff

	repSucceeded            = 0x00
	repGeneralFailure       = 0x01
	repConnectionNotAllowed = 0x02
	repNetworkUnreachable   = 0x03
	repHostUnreachable      = 0x04
	repConnectionRefused    = 0x05
	repTTLExpired           = 0x06
	repCommandUnsupported   = 0x07
	repAddressUnsupported   = 0x08
)

type Dialer interface {
	DialContext(ctx context.Context, network, address string) (net.Conn, error)
}

type Config struct {
	StartTripped         bool
	RequireCustomDialer  bool
	DialContext          func(context.Context, string, string) (net.Conn, error)
	Resolve              func(context.Context, string) ([]netip.Addr, error)
	AllowDestination     func(netip.Addr) bool
	AllowHost            func(string) bool
	AllowIPv4, AllowIPv6 bool
	OnUserActivity       func()
	Username             string
	Password             string
	// RequireAuth forces RFC 1929 authentication even when Username and
	// Password are empty. Normally non-empty credentials imply RequireAuth.
	RequireAuth      bool
	Dialer           Dialer
	HandshakeTimeout time.Duration
	DialTimeout      time.Duration
	MaxSessions      int
	IdleTimeout      time.Duration
}

type Server struct {
	cfg Config

	mu       sync.Mutex
	killed   bool
	closed   bool
	listener net.Listener
	active   map[*session]struct{}
	wg       sync.WaitGroup
}

type session struct {
	client net.Conn
	target net.Conn
	ctx    context.Context
	cancel context.CancelFunc
}

func NewServer(cfg Config) *Server {
	s, err := New(cfg)
	if err != nil {
		panic(err)
	}
	return s
}

func New(cfg Config) (*Server, error) {
	if cfg.RequireCustomDialer && cfg.DialContext == nil {
		return nil, errors.New("tunnel SOCKS requires a custom dialer")
	}
	if cfg.DialContext == nil {
		if cfg.Dialer == nil {
			cfg.Dialer = &net.Dialer{}
		}
		cfg.DialContext = cfg.Dialer.DialContext
	}
	if cfg.RequireCustomDialer || cfg.Resolve != nil || cfg.AllowHost != nil || cfg.AllowIPv4 || cfg.AllowIPv6 {
		if cfg.AllowDestination == nil {
			cfg.AllowDestination = func(addr netip.Addr) bool { return !IsBlockedDestinationAddr(addr) }
		}
	}
	if cfg.HandshakeTimeout <= 0 {
		cfg.HandshakeTimeout = 10 * time.Second
	}
	if cfg.DialTimeout <= 0 {
		cfg.DialTimeout = 15 * time.Second
	}
	if cfg.MaxSessions <= 0 {
		cfg.MaxSessions = 128
	}
	if cfg.IdleTimeout <= 0 {
		cfg.IdleTimeout = 5 * time.Minute
	}
	return &Server{cfg: cfg, killed: cfg.StartTripped, active: make(map[*session]struct{})}, nil
}

func (s *Server) authRequired() bool {
	return s.cfg.RequireAuth || s.cfg.Username != "" || s.cfg.Password != ""
}

// Serve accepts until Close is called or the listener fails. A tripped kill
// switch does not stop the accept loop; new connections are immediately
// rejected and closed instead.
func (s *Server) Serve(listener net.Listener) error {
	if listener == nil {
		return errors.New("listener is nil")
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errors.New("server is closed")
	}
	if s.listener != nil {
		s.mu.Unlock()
		return errors.New("server is already serving")
	}
	s.listener = listener
	s.mu.Unlock()
	defer s.Close()

	for {
		conn, err := listener.Accept()
		if err != nil {
			s.mu.Lock()
			closed := s.closed
			s.mu.Unlock()
			if closed || errors.Is(err, net.ErrClosed) {
				return nil
			}
			return err
		}

		s.mu.Lock()
		if s.killed || s.closed || len(s.active) >= s.cfg.MaxSessions {
			s.mu.Unlock()
			_ = conn.Close()
			continue
		}
		ctx, cancel := context.WithCancel(context.Background())
		session := &session{client: conn, ctx: ctx, cancel: cancel}
		s.active[session] = struct{}{}
		s.wg.Add(1)
		s.mu.Unlock()
		go s.handle(session)
	}
}

// Close stops accepting and closes every active connection. It is safe to
// call multiple times.
func (s *Server) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		s.wg.Wait()
		return nil
	}
	s.closed = true
	listener := s.listener
	s.closeSessionsLocked()
	s.mu.Unlock()

	if listener != nil {
		_ = listener.Close()
	}
	s.wg.Wait()
	return nil
}

// TripKillSwitch makes the server fail closed. Existing connections are
// closed immediately and future accepts are rejected.
func (s *Server) TripKillSwitch() {
	s.mu.Lock()
	if s.killed {
		s.mu.Unlock()
		return
	}
	s.killed = true
	s.closeSessionsLocked()
	s.mu.Unlock()
}

func (s *Server) ResetKillSwitch() {
	s.mu.Lock()
	s.killed = false
	s.mu.Unlock()
}

func (s *Server) KillSwitchTripped() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.killed
}

func (s *Server) closeSessionsLocked() {
	for session := range s.active {
		session.cancel()
		_ = session.client.Close()
		if session.target != nil {
			_ = session.target.Close()
		}
	}
}

func (s *Server) handle(session *session) {
	conn := session.client
	defer s.wg.Done()
	defer func() {
		session.cancel()
		s.mu.Lock()
		delete(s.active, session)
		s.mu.Unlock()
		_ = conn.Close()
	}()

	_ = conn.SetDeadline(time.Now().Add(s.cfg.HandshakeTimeout))
	target, err := s.negotiate(session)
	if err != nil {
		return
	}
	_ = conn.SetDeadline(time.Time{})
	if target != nil {
		defer target.Close()
		relay(conn, target, s.cfg.IdleTimeout, s.cfg.OnUserActivity)
	}
}

func (s *Server) negotiate(session *session) (net.Conn, error) {
	client := session.client
	header := make([]byte, 2)
	if _, err := io.ReadFull(client, header); err != nil {
		return nil, err
	}
	if header[0] != Version {
		return nil, errors.New("unsupported SOCKS version")
	}
	nmethods := int(header[1])
	if nmethods == 0 {
		_, _ = client.Write([]byte{Version, methodNone})
		return nil, errors.New("client offered no authentication methods")
	}
	methods := make([]byte, nmethods)
	if _, err := io.ReadFull(client, methods); err != nil {
		return nil, err
	}

	want := byte(methodNoAuth)
	if s.authRequired() {
		want = methodUserPassword
	}
	if !containsByte(methods, want) {
		_, _ = client.Write([]byte{Version, methodNone})
		return nil, errors.New("client did not offer required authentication method")
	}
	if _, err := client.Write([]byte{Version, want}); err != nil {
		return nil, err
	}
	if want == methodUserPassword {
		if err := s.authenticate(client); err != nil {
			return nil, err
		}
	}
	return s.connect(session)
}

func (s *Server) authenticate(conn net.Conn) error {
	header := make([]byte, 2)
	if _, err := io.ReadFull(conn, header); err != nil {
		return err
	}
	if header[0] != 0x01 {
		return errors.New("unsupported username/password authentication version")
	}
	ulen := int(header[1])
	if ulen == 0 {
		_, _ = conn.Write([]byte{0x01, 0x01})
		return errors.New("empty SOCKS username")
	}
	username := make([]byte, ulen)
	if _, err := io.ReadFull(conn, username); err != nil {
		return err
	}
	plenByte := make([]byte, 1)
	if _, err := io.ReadFull(conn, plenByte); err != nil {
		return err
	}
	plen := int(plenByte[0])
	if plen == 0 {
		_, _ = conn.Write([]byte{0x01, 0x01})
		return errors.New("empty SOCKS password")
	}
	password := make([]byte, plen)
	if _, err := io.ReadFull(conn, password); err != nil {
		return err
	}

	userOK := subtle.ConstantTimeCompare(username, []byte(s.cfg.Username)) == 1
	passOK := subtle.ConstantTimeCompare(password, []byte(s.cfg.Password)) == 1
	if !userOK || !passOK {
		_, _ = conn.Write([]byte{0x01, 0x01})
		return errors.New("invalid SOCKS credentials")
	}
	_, err := conn.Write([]byte{0x01, 0x00})
	return err
}

func (s *Server) connect(session *session) (net.Conn, error) {
	client := session.client
	head := make([]byte, 4)
	if _, err := io.ReadFull(client, head); err != nil {
		return nil, err
	}
	if head[0] != Version || head[2] != 0x00 {
		return nil, errors.New("malformed SOCKS request")
	}
	if head[1] != cmdConnect {
		s.writeReply(client, repCommandUnsupported, nil)
		return nil, errors.New("unsupported SOCKS command")
	}

	host, err := readAddress(client, head[3])
	if err != nil {
		s.writeReply(client, repAddressUnsupported, nil)
		return nil, err
	}
	portBytes := make([]byte, 2)
	if _, err := io.ReadFull(client, portBytes); err != nil {
		return nil, err
	}
	port := binary.BigEndian.Uint16(portBytes)
	if port == 0 {
		s.writeReply(client, repGeneralFailure, nil)
		return nil, errors.New("invalid destination port")
	}
	ctx, cancel := context.WithTimeout(session.ctx, s.cfg.DialTimeout)
	defer cancel()
	host, network, code := s.destination(ctx, host, head[3])
	if code != repSucceeded {
		s.writeReply(client, code, nil)
		return nil, errors.New("destination unavailable")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.cfg.OnUserActivity != nil {
		s.cfg.OnUserActivity()
	}
	target, err := s.cfg.DialContext(ctx, network, net.JoinHostPort(host, strconv.Itoa(int(port))))
	if err != nil {
		if session.ctx.Err() != nil {
			s.writeReply(client, repConnectionNotAllowed, nil)
		} else {
			s.writeReply(client, replyCodeForError(err), nil)
		}
		return nil, err
	}
	s.mu.Lock()
	if ctx.Err() != nil {
		s.mu.Unlock()
		target.Close()
		s.writeReply(client, replyCodeForError(ctx.Err()), nil)
		return nil, ctx.Err()
	}
	session.target = target
	s.mu.Unlock()
	if err := s.writeReply(client, repSucceeded, target.LocalAddr()); err != nil {
		target.Close()
		return nil, err
	}
	return target, nil
}

var blockedPrefixes = func() []netip.Prefix {
	var prefixes []netip.Prefix
	for _, s := range strings.Fields("0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/4 240.0.0.0/4 ::/128 ::1/128 64:ff9b::/96 fc00::/7 fe80::/10 ff00::/8") {
		prefixes = append(prefixes, netip.MustParsePrefix(s))
	}
	return prefixes
}()

func IsBlockedDestinationAddr(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return true
	}
	addr = addr.Unmap()
	for _, prefix := range blockedPrefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

func IsBlockedDestinationHost(host string) bool {
	if !validSOCKSDomain(host) {
		return true
	}
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if !strings.Contains(host, ".") {
		return true
	}
	for _, suffix := range []string{".localhost", ".local", ".internal", ".arpa"} {
		if strings.HasSuffix(host, suffix) {
			return true
		}
	}
	return false
}

func (s *Server) destination(ctx context.Context, host string, atyp byte) (string, string, byte) {
	cfg := &s.cfg
	locked := cfg.AllowIPv4 || cfg.AllowIPv6
	var addresses []netip.Addr
	if atyp == atypDomain {
		if IsBlockedDestinationHost(host) || (cfg.AllowHost != nil && !cfg.AllowHost(host)) {
			return "", "", repConnectionNotAllowed
		}
		if cfg.Resolve == nil {
			if cfg.RequireCustomDialer || cfg.AllowDestination != nil || locked {
				return "", "", repNetworkUnreachable
			}
			return host, "tcp", repSucceeded
		}
		var err error
		// A DNS blackhole is also user-initiated tunnel traffic.
		if cfg.OnUserActivity != nil {
			cfg.OnUserActivity()
		}
		addresses, err = cfg.Resolve(ctx, host)
		if err != nil {
			return "", "", repHostUnreachable
		}
	} else {
		addresses = []netip.Addr{netip.MustParseAddr(host)}
	}

	var pinned netip.Addr
	for _, addr := range addresses {
		if !addr.IsValid() || addr.Zone() != "" {
			return "", "", repConnectionNotAllowed
		}
		addr = addr.Unmap()
		disabled := locked && (addr.Is4() && !cfg.AllowIPv4 || addr.Is6() && !cfg.AllowIPv6)
		if atyp != atypDomain && disabled {
			return "", "", repNetworkUnreachable
		}
		if cfg.AllowDestination != nil && !cfg.AllowDestination(addr) {
			return "", "", repConnectionNotAllowed
		}
		if atyp == atypIPv6 && locked && !cfg.AllowIPv6 {
			return "", "", repNetworkUnreachable
		}
		if disabled {
			continue
		}
		if !pinned.IsValid() {
			pinned = addr
		}
	}
	if !pinned.IsValid() {
		return "", "", repNetworkUnreachable
	}
	if pinned.Is4() {
		return pinned.String(), "tcp4", repSucceeded
	}
	return pinned.String(), "tcp6", repSucceeded
}

func readAddress(r io.Reader, atyp byte) (string, error) {
	switch atyp {
	case atypIPv4:
		buf := make([]byte, 4)
		if _, err := io.ReadFull(r, buf); err != nil {
			return "", err
		}
		return netip.AddrFrom4([4]byte(buf)).String(), nil
	case atypIPv6:
		buf := make([]byte, 16)
		if _, err := io.ReadFull(r, buf); err != nil {
			return "", err
		}
		return netip.AddrFrom16([16]byte(buf)).String(), nil
	case atypDomain:
		lengthByte := make([]byte, 1)
		if _, err := io.ReadFull(r, lengthByte); err != nil {
			return "", err
		}
		length := int(lengthByte[0])
		if length == 0 {
			return "", nil
		}
		buf := make([]byte, length)
		if _, err := io.ReadFull(r, buf); err != nil {
			return "", err
		}
		host := string(buf)
		if !validSOCKSDomain(host) {
			return "", errors.New("invalid SOCKS domain name")
		}
		return host, nil
	default:
		return "", errors.New("unsupported SOCKS address type")
	}
}

func validSOCKSDomain(host string) bool {
	host = strings.TrimSuffix(host, ".")
	if len(host) > 253 {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if label == "" || len(label) > 63 || strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") {
			return false
		}
		for _, r := range label {
			if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != '-' && r != '_' {
				return false
			}
		}
	}
	return true
}

func (s *Server) writeReply(w io.Writer, reply byte, bound net.Addr) error {
	response := []byte{Version, reply, 0x00, atypIPv4, 0, 0, 0, 0, 0, 0}
	if tcp, ok := bound.(*net.TCPAddr); ok {
		if ip4 := tcp.IP.To4(); ip4 != nil {
			copy(response[3:], []byte{atypIPv4, ip4[0], ip4[1], ip4[2], ip4[3]})
		} else if ip16 := tcp.IP.To16(); ip16 != nil {
			response = make([]byte, 22)
			response[0], response[1], response[2], response[3] = Version, reply, 0, atypIPv6
			copy(response[4:20], ip16)
		}
		binary.BigEndian.PutUint16(response[len(response)-2:], uint16(tcp.Port))
	}
	_, err := w.Write(response)
	return err
}

func replyCodeForError(err error) byte {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return repHostUnreachable
	case errors.Is(err, io.EOF):
		return repConnectionRefused
	default:
		var opErr *net.OpError
		if errors.As(err, &opErr) && opErr.Err != nil {
			text := strings.ToLower(opErr.Err.Error())
			if strings.Contains(text, "refused") {
				return repConnectionRefused
			}
			if strings.Contains(text, "network is unreachable") {
				return repNetworkUnreachable
			}
		}
		return repGeneralFailure
	}
}

// Both directions share an inactivity deadline, including blocked writes.
type activityReader struct {
	io.Reader
	touch func()
}

func (r activityReader) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	if n > 0 {
		r.touch()
	}
	return n, err
}

// Relay copies both directions until EOF or inactivity.
func Relay(a, b net.Conn, idle time.Duration) {
	relay(a, b, idle, nil)
}

func relay(a, b net.Conn, idle time.Duration, onWrite func()) {
	touch := func() {
		deadline := time.Now().Add(idle)
		_ = a.SetDeadline(deadline)
		_ = b.SetDeadline(deadline)
	}
	touch()
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		copyStream(a, b, touch)
	}()
	go func() {
		defer wg.Done()
		copyStream(b, a, func() {
			touch()
			if onWrite != nil {
				onWrite()
			}
		})
	}()
	wg.Wait()
}

func copyStream(dst, src net.Conn, touch func()) {
	_, err := io.Copy(dst, activityReader{src, touch})
	if half, ok := dst.(interface{ CloseWrite() error }); ok && err == nil {
		if half.CloseWrite() == nil {
			return
		}
	}
	_ = dst.Close()
	_ = src.Close()
}

func containsByte(values []byte, want byte) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}
