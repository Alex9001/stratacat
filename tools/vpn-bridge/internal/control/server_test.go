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
	"strings"
	"sync"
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

func TestControlServerUnixSocketUses0600(t *testing.T) {
	socketPath := filepath.Join(t.TempDir(), "control.sock")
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
	if err := server.Close(ctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
		t.Fatal(err)
	}
	if _, err := os.Lstat(socketPath); !os.IsNotExist(err) {
		t.Fatalf("socket cleanup err = %v", err)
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
