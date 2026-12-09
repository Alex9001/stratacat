package client

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	"brandbrowser-agent/internal/protocol"
)

func TestTransportAuthenticationAndConcurrentCalls(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	local, remote := net.Pipe()
	defer local.Close()
	defer remote.Close()
	server := make(chan error, 1)
	waitEntered := make(chan struct{})
	go func() { server <- mockExchange(remote, waitEntered) }()
	conn, err := authenticate(ctx, local, "session-token")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	// A rejected request must not put even a partial frame on the socket.
	if err := conn.Call(ctx, "oversized", strings.Repeat("a", protocol.MaxRequestBytes), nil); err == nil ||
		!strings.Contains(err.Error(), "size limit") {
		t.Fatalf("oversized request = %v", err)
	}

	// The first call stays in flight while the second gets a response.
	waitCtx, cancelWait := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancelWait()
	waited := make(chan error, 1)
	go func() { waited <- conn.Call(waitCtx, "page.wait_for", nil, nil) }()
	select {
	case <-waitEntered:
	case <-ctx.Done():
		t.Fatal("wait call never reached the server")
	}
	var result string
	if err := conn.Call(ctx, "dialog.handle", nil, &result); err != nil || result != "handled" {
		t.Fatalf("dialog result = %q, %v", result, err)
	}
	if err := <-waited; !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("wait error = %v", err)
	}
	if err := conn.Call(ctx, "page.snapshot", nil, &result); err != nil || result != "snapshot" {
		t.Fatalf("snapshot result = %q, %v", result, err)
	}
	if err := <-server; err != nil {
		t.Fatal(err)
	}
	select {
	case <-conn.Done():
	case <-ctx.Done():
		t.Fatal("client did not close on EOF")
	}
	if err := conn.Call(ctx, "page.snapshot", nil, nil); !errors.Is(err, io.EOF) && !errors.Is(err, net.ErrClosed) {
		t.Fatalf("call after EOF = %v", err)
	}
}

func mockExchange(conn net.Conn, waitEntered chan<- struct{}) error {
	defer conn.Close()
	scanner := protocol.Scanner(conn)
	enc := json.NewEncoder(conn)
	type request struct {
		ID     json.RawMessage            `json:"id"`
		Method string                     `json:"method"`
		Params map[string]json.RawMessage `json:"params"`
	}
	send := func(id json.RawMessage, result any) error {
		return enc.Encode(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
	}
	var waitID json.RawMessage
	for scanner.Scan() {
		var req request
		if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
			return err
		}
		switch req.Method {
		case "auth":
			if string(req.Params["token"]) != `"session-token"` {
				return errors.New("missing session token")
			}
			if err := send(req.ID, map[string]bool{"ok": true}); err != nil {
				return err
			}
		case "page.wait_for":
			waitID = req.ID
			close(waitEntered)
		case "dialog.handle":
			if err := send(req.ID, "handled"); err != nil {
				return err
			}
		case "page.snapshot":
			if waitID == nil {
				return errors.New("missing wait request")
			}
			if err := send(waitID, "late result"); err != nil {
				return err
			}
			return send(req.ID, "snapshot")
		default:
			return fmt.Errorf("unexpected method %s", req.Method)
		}
	}
	return errors.New("client disconnected early")
}
