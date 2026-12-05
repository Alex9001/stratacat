// Package testserver provides a mock browser socket for integration tests.
package testserver

import (
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"testing"

	"brandbrowser-agent/internal/protocol"
)

type Request struct {
	ID     json.RawMessage            `json:"id"`
	Method string                     `json:"method"`
	Params map[string]json.RawMessage `json:"params"`
}

func (r Request) String(key string) string {
	var value string
	json.Unmarshal(r.Params[key], &value)
	return value
}

type Handler func(Request) (any, *protocol.Error)

// Runtime returns a short absolute alias for a private test directory so
// discovery tests work even in checkouts with long paths.
func Runtime(t *testing.T) string {
	t.Helper()
	dir, err := os.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { dir.Close() })
	runtime := "/proc/self/fd/" + strconv.FormatUint(uint64(dir.Fd()), 10)
	if err := os.Mkdir(filepath.Join(runtime, "bb"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("XDG_RUNTIME_DIR", runtime)
	t.Setenv("BRANDBROWSER_AGENT_SOCK", "")
	return runtime
}

func Start(t *testing.T, runtime, hash, profile string, handler Handler) string {
	t.Helper()
	stem := filepath.Join(runtime, "bb", hash+"-"+strconv.Itoa(os.Getpid()))
	socket := stem + ".sock"
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: socket, Net: "unix"})
	if errors.Is(err, syscall.EPERM) {
		t.Skipf("Unix socket listeners are prohibited in this environment: %v", err)
	}
	if err != nil {
		t.Fatal(err)
	}
	var workers sync.WaitGroup
	done := make(chan struct{})
	var connections sync.Map
	go func() {
		defer close(done)
		for {
			conn, err := ln.AcceptUnix()
			if err != nil {
				return
			}
			connections.Store(conn, true)
			workers.Add(1)
			go func() {
				defer workers.Done()
				defer conn.Close()
				defer connections.Delete(conn)
				serve(conn, handler)
			}()
		}
	}()
	t.Cleanup(func() {
		ln.Close()
		<-done
		connections.Range(func(key, _ any) bool {
			key.(*net.UnixConn).Close()
			return true
		})
		workers.Wait()
	})

	if err := os.Chmod(socket, 0600); err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(map[string]any{
		"version": 1, "pid": os.Getpid(), "profile_hash": hash, "profile_name": profile,
		"socket_path": socket, "auth_token": "bootstrap-token", "started_at": "2025-11-25T00:00:00Z",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stem+".json", data, 0600); err != nil {
		t.Fatal(err)
	}
	return socket
}

func serve(conn net.Conn, handler Handler) {
	scanner := protocol.Scanner(conn)
	var write sync.Mutex
	var pending sync.WaitGroup
	defer pending.Wait()
	for scanner.Scan() {
		var req Request
		if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
			return
		}
		pending.Add(1)
		go func() {
			defer pending.Done()
			result, rpcError := handler(req)
			response := map[string]any{"jsonrpc": "2.0", "id": req.ID}
			if rpcError != nil {
				response["error"] = rpcError
			} else {
				response["result"] = result
			}
			write.Lock()
			defer write.Unlock()
			json.NewEncoder(conn).Encode(response)
		}()
	}
}
