package client

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

const tcpTestToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func writeTCPDiscovery(t *testing.T, path, endpoint string) {
	t.Helper()
	data, err := json.Marshal(map[string]any{
		"version": 1, "transport": "tcp", "endpoint": endpoint, "socket_path": "",
		"pid": os.Getpid(), "profile_name": "tcp-test", "auth_token": tcpTestToken,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestTCPDiscoveryAndAuthentication(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skipf("loopback TCP listeners are prohibited: %v", err)
	}
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			conn.SetDeadline(time.Now().Add(time.Second))
			var request struct {
				ID     uint64            `json:"id"`
				Method string            `json:"method"`
				Params map[string]string `json:"params"`
			}
			if json.NewDecoder(conn).Decode(&request) == nil {
				ok := request.Method == "auth" && request.Params["token"] == tcpTestToken
				json.NewEncoder(conn).Encode(map[string]any{
					"jsonrpc": "2.0", "id": request.ID, "result": map[string]bool{"ok": ok},
				})
			}
			conn.Close()
		}
	}()
	t.Cleanup(func() {
		listener.Close()
		<-done
	})

	base := t.TempDir()
	dir := filepath.Join(base, "bb")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS == "windows" {
		t.Setenv("LOCALAPPDATA", base)
	} else {
		t.Setenv("XDG_RUNTIME_DIR", base)
	}
	path := filepath.Join(dir, "tcp-test.json")
	endpoint := listener.Addr().String()
	writeTCPDiscovery(t, path, endpoint)
	d, err := readDiscovery(path)
	if err != nil || d.Transport != "tcp" || d.Address() != endpoint || d.AuthToken != tcpTestToken {
		t.Fatalf("readDiscovery = %+v, %v", d, err)
	}
	if err := probe(d); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := connectDiscovery(ctx, d, d.AuthToken)
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
	if conn.SocketPath() != endpoint {
		t.Fatalf("connection address = %s, want %s", conn.SocketPath(), endpoint)
	}
	if conn, err := connectDiscovery(ctx, d, "wrong-token"); err == nil {
		conn.Close()
		t.Fatal("accepted an invalid token")
	}
	for _, target := range []Target{{Profile: "tcp-test"}, {Socket: endpoint}} {
		conn, err := Connect(ctx, target, "")
		if runtime.GOOS == "windows" {
			if err != nil {
				t.Fatal(err)
			}
			conn.Close()
		} else if err == nil {
			conn.Close()
			t.Fatal("TCP discovery bypassed the Unix peer credential check")
		}
	}
}

func TestTCPDiscoveryRejectsInvalidEndpoints(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "bb")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for _, endpoint := range []string{
		"localhost:1234", "127.0.0.2:1234", "0.0.0.0:1234", "192.0.2.1:1234",
		"[::1]:1234", "[::ffff:127.0.0.1]:1234", "127.0.0.1:0",
		"127.0.0.1:65536", "127.0.0.1:+80", "127.0.0.1:http",
	} {
		t.Run(endpoint, func(t *testing.T) {
			path := filepath.Join(dir, "bad.json")
			writeTCPDiscovery(t, path, endpoint)
			if _, err := readDiscovery(path); err == nil || !strings.Contains(err.Error(), "loopback endpoint") {
				t.Fatalf("readDiscovery returned %v", err)
			}
			if conn, err := (Discovery{Transport: "tcp", Endpoint: endpoint}).dial(context.Background()); err == nil {
				conn.Close()
				t.Fatal("dialed an invalid endpoint")
			}
		})
	}
}
