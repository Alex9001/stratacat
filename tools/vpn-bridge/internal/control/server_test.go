package control

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

const testToken = "0123456789abcdef0123456789abcdef"

type fakeController struct {
	mu       sync.Mutex
	tunnels  map[string]Tunnel
	startErr error
}

func newFakeController() *fakeController {
	return &fakeController{tunnels: make(map[string]Tunnel)}
}

func (f *fakeController) ListTunnels(context.Context) []Tunnel {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]Tunnel, 0, len(f.tunnels))
	for _, tunnel := range f.tunnels {
		out = append(out, tunnel)
	}
	return out
}

func (f *fakeController) StartTunnel(_ context.Context, req StartTunnelRequest) (Tunnel, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.startErr != nil {
		return Tunnel{}, f.startErr
	}
	if _, exists := f.tunnels[req.ID]; exists {
		return Tunnel{}, fmt.Errorf("%w: duplicate", ErrInvalidRequest)
	}
	tunnel := Tunnel{ID: req.ID, Type: req.Type, State: "running", CreatedAt: time.Now(), UpdatedAt: time.Now()}
	f.tunnels[req.ID] = tunnel
	return tunnel, nil
}

func (f *fakeController) RestartTunnel(_ context.Context, id string) (Tunnel, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	tunnel, ok := f.tunnels[id]
	if !ok {
		return Tunnel{}, ErrNotFound
	}
	tunnel.State = "running"
	tunnel.UpdatedAt = time.Now()
	f.tunnels[id] = tunnel
	return tunnel, nil
}

func (f *fakeController) StopTunnel(_ context.Context, id string) (Tunnel, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	tunnel, ok := f.tunnels[id]
	if !ok {
		return Tunnel{}, ErrNotFound
	}
	tunnel.State = "stopped"
	tunnel.UpdatedAt = time.Now()
	f.tunnels[id] = tunnel
	return tunnel, nil
}

func (f *fakeController) DeleteTunnel(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.tunnels[id]; !ok {
		return ErrNotFound
	}
	delete(f.tunnels, id)
	return nil
}

func (f *fakeController) TunnelStatus(_ context.Context, id string) (Tunnel, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	tunnel, ok := f.tunnels[id]
	if !ok {
		return Tunnel{}, ErrNotFound
	}
	return tunnel, nil
}

func (f *fakeController) ValidateTunnel(_ context.Context, req ValidateRequest) error {
	if req.Config == "valid" {
		return nil
	}
	return fmt.Errorf("%w: invalid test config", ErrInvalidRequest)
}

func controlHandler(t *testing.T) http.Handler {
	t.Helper()
	server, err := NewServer(ServerConfig{Token: testToken}, newFakeController())
	if err != nil {
		t.Fatal(err)
	}
	return server.http.Handler
}

type httpClient interface {
	Do(*http.Request) (*http.Response, error)
}

type handlerClient struct {
	http.Handler
}

func (c handlerClient) Do(req *http.Request) (*http.Response, error) {
	recorder := httptest.NewRecorder()
	c.ServeHTTP(recorder, req)
	return recorder.Result(), nil
}

func doJSON(t *testing.T, client httpClient, method, url string, body any, token string) (int, []byte) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, data
}

func TestControlServerRequiresBearerToken(t *testing.T) {
	client := handlerClient{controlHandler(t)}
	for _, token := range []string{"", "wrong"} {
		status, _ := doJSON(t, client, http.MethodGet, "/health", nil, token)
		if status != http.StatusUnauthorized {
			t.Fatalf("status for token %q = %d, want 401", token, status)
		}
	}
	status, body := doJSON(t, client, http.MethodGet, "/health", nil, testToken)
	if status != http.StatusOK || !strings.Contains(string(body), `"ok":true`) {
		t.Fatalf("health status/body = %d %s", status, body)
	}
}

func TestControlServerTunnelLifecycleEndpoints(t *testing.T) {
	client := handlerClient{controlHandler(t)}
	start := StartTunnelRequest{ID: "vpn1", Type: "wireguard", Config: "valid"}
	status, body := doJSON(t, client, http.MethodPost, "/tunnels", start, testToken)
	if status != http.StatusOK || !strings.Contains(string(body), `"state":"running"`) {
		t.Fatalf("start status/body = %d %s", status, body)
	}

	status, body = doJSON(t, client, http.MethodGet, "/tunnels", nil, testToken)
	if status != http.StatusOK || !strings.Contains(string(body), "vpn1") {
		t.Fatalf("list status/body = %d %s", status, body)
	}
	status, body = doJSON(t, client, http.MethodGet, "/tunnels/vpn1", nil, testToken)
	if status != http.StatusOK || !strings.Contains(string(body), "vpn1") {
		t.Fatalf("status endpoint = %d %s", status, body)
	}
	status, body = doJSON(t, client, http.MethodPost, "/tunnels/vpn1/reverify", nil, testToken)
	if status != http.StatusOK || !strings.Contains(string(body), `"id":"vpn1"`) {
		t.Fatalf("reverify: %d %s", status, body)
	}
	status, body = doJSON(t, client, http.MethodPost, "/tunnels/vpn1/stop", nil, testToken)
	if status != http.StatusOK || !strings.Contains(string(body), `"state":"stopped"`) {
		t.Fatalf("stop status/body = %d %s", status, body)
	}
	status, body = doJSON(t, client, http.MethodPost, "/tunnels/vpn1/start", nil, testToken)
	if status != http.StatusOK || !strings.Contains(string(body), `"state":"running"`) {
		t.Fatalf("restart status/body = %d %s", status, body)
	}

	// Action-shaped aliases expose the same lifecycle operations for callers
	// that do not use resource-shaped URLs.
	status, body = doJSON(t, client, http.MethodPost, "/tunnels/status", TunnelActionRequest{ID: "vpn1"}, testToken)
	if status != http.StatusOK || !strings.Contains(string(body), "vpn1") {
		t.Fatalf("action status response = %d %s", status, body)
	}
	status, body = doJSON(t, client, http.MethodPost, "/tunnels/stop", TunnelActionRequest{ID: "vpn1"}, testToken)
	if status != http.StatusOK || !strings.Contains(string(body), `"state":"stopped"`) {
		t.Fatalf("action stop response = %d %s", status, body)
	}
	start.ID = "vpn2"
	status, body = doJSON(t, client, http.MethodPost, "/tunnels/start", start, testToken)
	if status != http.StatusOK || !strings.Contains(string(body), `"state":"running"`) {
		t.Fatalf("action start response = %d %s", status, body)
	}
	status, body = doJSON(t, client, http.MethodDelete, "/tunnels/vpn2", nil, testToken)
	if status != http.StatusNoContent {
		t.Fatalf("delete: %d %s", status, body)
	}
	status, _ = doJSON(t, client, http.MethodGet, "/tunnels/vpn2", nil, testToken)
	if status != http.StatusNotFound {
		t.Fatalf("status after delete: %d", status)
	}

}

func TestControlServerValidateEndpoint(t *testing.T) {
	client := handlerClient{controlHandler(t)}
	status, body := doJSON(t, client, http.MethodPost, "/validate", ValidateRequest{Type: "wireguard", Config: "valid"}, testToken)
	if status != http.StatusOK || !strings.Contains(string(body), `"valid":true`) {
		t.Fatalf("valid response = %d %s", status, body)
	}
	status, body = doJSON(t, client, http.MethodPost, "/validate", ValidateRequest{Type: "wireguard", Config: "bad"}, testToken)
	if status != http.StatusOK || !strings.Contains(string(body), `"valid":false`) {
		t.Fatalf("invalid response = %d %s", status, body)
	}
}

func TestControlServerRejectsMissingTunnelAndBadJSON(t *testing.T) {
	client := handlerClient{controlHandler(t)}
	status, _ := doJSON(t, client, http.MethodGet, "/tunnels/missing", nil, testToken)
	if status != http.StatusNotFound {
		t.Fatalf("missing tunnel status = %d, want 404", status)
	}

	req, err := http.NewRequest(http.MethodPost, "/validate", strings.NewReader(`{"type":`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+testToken)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad JSON status = %d, want 400", resp.StatusCode)
	}
}

func TestControlServerRejectsReservedTunnelIDs(t *testing.T) {
	client := handlerClient{controlHandler(t)}
	for _, id := range []string{"start", "stop", "status", "restart", "validate", "health", "StArT", "STOP", "Status", "RESTART", "Validate", "Health"} {
		t.Run(id, func(t *testing.T) {
			start := StartTunnelRequest{ID: id, Type: "wireguard", Config: "valid"}
			action := TunnelActionRequest{ID: id}
			for _, req := range []struct {
				method string
				path   string
				body   any
			}{
				{http.MethodPost, "/tunnels", start},
				{http.MethodPost, "/tunnels/start", start},
				{http.MethodGet, "/tunnels/" + id, nil},
				{http.MethodGet, "/tunnels/" + id + "/status", nil},
				{http.MethodPost, "/tunnels/" + id + "/start", nil},
				{http.MethodPost, "/tunnels/" + id + "/stop", nil},
				{http.MethodPost, "/tunnels/stop", action},
				{http.MethodPost, "/tunnels/status", action},
				{http.MethodGet, "/tunnels/status?id=" + id, nil},
			} {
				status, body := doJSON(t, client, req.method, req.path, req.body, testToken)
				if status != http.StatusBadRequest || !strings.Contains(string(body), "tunnel ID is reserved") {
					t.Errorf("%s %s = %d %s, want 400 reserved tunnel ID", req.method, req.path, status, body)
				}
			}
		})
	}
}

func listenTestUnixSocket(t *testing.T, path string) *net.UnixListener {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("UNIX control sockets are not used on Windows")
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
			t.Skipf("UNIX sockets unavailable: %v", err)
		}
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	return listener
}

func shortSocketDir(t *testing.T) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		return t.TempDir()
	}
	// macOS caps sockaddr_un.sun_path at 104 bytes; /var/folders/.../T/Test... can exceed it.
	dir, err := os.MkdirTemp("/tmp", "sc-ctl-*")
	if err != nil {
		return t.TempDir()
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func TestControlServerRecoversStaleSocket(t *testing.T) {
	path := filepath.Join(shortSocketDir(t), "control.sock")
	stale := listenTestUnixSocket(t, path)
	stale.SetUnlinkOnClose(false)
	if err := stale.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(path); err != nil {
		t.Fatal(err)
	}

	server, err := NewServer(ServerConfig{Token: testToken, UnixSocket: path}, newFakeController())
	if err != nil {
		t.Fatal(err)
	}
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close(context.Background()) })
	current, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	if current.Mode() != os.ModeSocket|0o600 {
		t.Fatalf("expected a 0600 socket, got %v", current.Mode())
	}
	conn, err := net.DialTimeout("unix", path, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
}

func TestRemoveStaleUnixSocketReturnsEarlyWhenProbeCannotSeePath(t *testing.T) {
	path := filepath.Join(shortSocketDir(t), "control.sock")
	stale := listenTestUnixSocket(t, path)
	stale.SetUnlinkOnClose(false)
	if err := stale.Close(); err != nil {
		t.Fatal(err)
	}
	original, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	dial := func(network, address string, timeout time.Duration) (net.Conn, error) {
		if network != "unix" || address != path || timeout != 200*time.Millisecond {
			t.Errorf("dial arguments = %q %q %v", network, address, timeout)
		}
		return nil, &os.SyscallError{Syscall: "connect", Err: syscall.ENOENT}
	}
	parent, err := openDirectory(filepath.Dir(path), false)
	if err != nil {
		t.Fatal(err)
	}
	defer parent.file.Close()
	if err := removeStaleUnixSocketWithDial(parent, path, dial); err != nil {
		t.Fatal(err)
	}
	current, err := os.Lstat(path)
	if err != nil || !os.SameFile(original, current) {
		t.Fatalf("ENOENT probe changed the socket: %v", err)
	}
}

func TestListenUnix0600RefusesActiveSocket(t *testing.T) {
	path := filepath.Join(shortSocketDir(t), "control.sock")
	listenTestUnixSocket(t, path)
	original, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	listener, err := listenUnix0600(path)
	if err == nil {
		listener.Close()
		t.Fatal("replacing an active UNIX socket unexpectedly succeeded")
	}
	if !strings.Contains(err.Error(), "active listener") {
		t.Fatalf("expected an active listener error, got %v", err)
	}
	current, err := os.Lstat(path)
	if err != nil || !os.SameFile(original, current) {
		t.Fatalf("active socket was changed: %v", err)
	}
	conn, err := net.DialTimeout("unix", path, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
}

func TestListenUnix0600PreservesNonSockets(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("UNIX control sockets are not used on Windows")
	}
	for _, entry := range []struct {
		name   string
		create func(string) error
	}{
		{"file", func(path string) error { return os.WriteFile(path, []byte("keep this file"), 0o600) }},
		{"directory", func(path string) error { return os.Mkdir(path, 0o700) }},
		{"symlink", func(path string) error { return os.Symlink("absent", path) }},
	} {
		t.Run(entry.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "control.sock")
			if err := entry.create(path); err != nil {
				t.Fatal(err)
			}
			original, err := os.Lstat(path)
			if err != nil {
				t.Fatal(err)
			}
			listener, err := listenUnix0600(path)
			if err == nil {
				listener.Close()
				t.Fatal("replacing a non-socket unexpectedly succeeded")
			}
			if !strings.Contains(err.Error(), "occupied by a non-socket") {
				t.Fatalf("expected a non-socket error, got %v", err)
			}
			current, err := os.Lstat(path)
			if err != nil || !os.SameFile(original, current) {
				t.Fatalf("existing %s was changed: %v", entry.name, err)
			}
		})
	}
}

func TestControlServerUnixSocketUses0600(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("UNIX control sockets are not used on Windows")
	}
	socketPath := filepath.Join(shortSocketDir(t), "control.sock")
	server, err := NewServer(ServerConfig{Token: testToken, UnixSocket: socketPath}, newFakeController())
	if err != nil {
		t.Fatal(err)
	}
	if err := server.Start(); err != nil {
		if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
			t.Skipf("UNIX sockets unavailable: %v", err)
		}
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close(context.Background()) })
	st, err := os.Stat(socketPath)
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode()&os.ModeSocket == 0 {
		t.Fatalf("%s is not a socket", socketPath)
	}
	if got := st.Mode().Perm(); got != 0o600 {
		t.Fatalf("socket mode = %o, want 600", got)
	}

	client := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
		var dialer net.Dialer
		return dialer.DialContext(ctx, "unix", socketPath)
	}}}
	status, body := doJSON(t, client, http.MethodGet, "http://control/health", nil, testToken)
	if status != http.StatusOK || !strings.Contains(string(body), `"ok":true`) {
		t.Fatalf("UNIX health = %d %s", status, body)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := server.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(socketPath); !os.IsNotExist(err) {
		t.Fatalf("socket cleanup err = %v", err)
	}
}

type shutdownTestListener struct {
	accepting chan struct{}
	shutdown  <-chan struct{}
	closed    atomic.Bool
}

func (l *shutdownTestListener) Accept() (net.Conn, error) {
	close(l.accepting)
	// Keep Serve registered until Shutdown attempts to close the listener.
	<-l.shutdown
	return nil, net.ErrClosed
}

func (l *shutdownTestListener) Close() error {
	if l.closed.Swap(true) {
		return net.ErrClosed
	}
	return nil
}

func (l *shutdownTestListener) Addr() net.Addr { return &net.UnixAddr{Net: "unix", Name: "test"} }

func TestControlServerCloseWithRegisteredListener(t *testing.T) {
	server, err := NewServer(ServerConfig{Token: testToken}, newFakeController())
	if err != nil {
		t.Fatal(err)
	}
	shutdown := make(chan struct{})
	listener := &shutdownTestListener{accepting: make(chan struct{}), shutdown: shutdown}
	server.listener = listener
	server.http.RegisterOnShutdown(func() { close(shutdown) })
	go func() { _ = server.http.Serve(listener) }()
	<-listener.accepting

	if err := server.Close(context.Background()); err != nil {
		t.Fatalf("close registered listener: %v", err)
	}
}

func TestControlServerRejectsNonLoopbackTCP(t *testing.T) {
	server, err := NewServer(ServerConfig{Token: testToken, Address: "0.0.0.0:0"}, newFakeController())
	if err != nil {
		t.Fatal(err)
	}
	if err := server.Start(); err == nil {
		t.Fatal("non-loopback bind unexpectedly succeeded")
	}
}

func TestJSONEnvelopeLimit(t *testing.T) {
	handler := controlHandler(t)
	const prefix = `{"config":"`
	const suffix = `"}`
	payload := strings.Repeat("x", (2<<20)-len(prefix)-len(suffix))
	body := prefix + payload + suffix
	for _, tc := range []struct {
		body string
		want int
	}{
		{body, http.StatusOK},
		{body + " ", http.StatusRequestEntityTooLarge},
		{prefix + payload + "x" + suffix, http.StatusRequestEntityTooLarge},
	} {
		req := httptest.NewRequest(http.MethodPost, "/validate", strings.NewReader(tc.body))
		req.Header.Set("Authorization", "Bearer "+testToken)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, req)
		if response.Code != tc.want {
			t.Errorf("%d byte envelope: HTTP %d, want %d", len(tc.body), response.Code, tc.want)
		}
	}
}

func (f *fakeController) ReverifyTunnel(ctx context.Context, id string) (Tunnel, error) {
	return f.TunnelStatus(ctx, id)
}
