package mcp_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"brandbrowser-agent/internal/mcp"
	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/testserver"
)

func TestMCPToolsAndSessionCleanup(t *testing.T) {
	runtime := testserver.Runtime(t)
	var calls []string
	var mu sync.Mutex
	dialogHandled := make(chan struct{})
	waitEntered := make(chan struct{})
	socket := testserver.Start(t, runtime, "aaaaaaaa", "example", func(req testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		calls = append(calls, req.Method)
		mu.Unlock()

		switch req.Method {
		case "auth":
			if req.String("token") == "bootstrap-token" {
				return map[string]bool{"ok": true}, nil
			}
		case "brands.list":
			return map[string]any{"brands": []map[string]string{{"uuid": "brand-id", "name": "Example"}}}, nil
		case "session.start":
			if req.String("brand") == "Example" {
				return map[string]any{"session_id": "job", "session_token": "job-token"}, nil
			}
		case "page.wait_for":
			close(waitEntered)
			select {
			case <-dialogHandled:
			case <-time.After(5 * time.Second):
				return nil, &protocol.Error{Code: -32000, Message: "dialog did not arrive while wait was in flight"}
			}
			return map[string]bool{"ok": true}, nil
		case "dialog.handle":
			close(dialogHandled)
			return map[string]bool{"ok": true}, nil
		case "page.screenshot":
			if req.String("session_id") == "job" && req.String("tab_id") == "tab" {
				return map[string]string{"mime_type": "image/png", "data_base64": "cG5n"}, nil
			}
		case "session.stop":
			if req.String("session_id") == "job" {
				return map[string]bool{"ok": true}, nil
			}
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected browser request"}
	})

	h := startMCP(t)
	t.Setenv("BRANDBROWSER_AGENT_SOCK", socket)
	h.run(t)
	initialized := h.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2024-11-05"})
	var init struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if err := json.Unmarshal(initialized, &init); err != nil || init.ProtocolVersion != "2024-11-05" {
		t.Fatalf("unexpected initialize result %s", initialized)
	}
	h.send(t, "", "notifications/initialized", nil)
	h.exchange(t, "ping", "ping", nil)

	var listed struct {
		Tools []struct {
			Name  string          `json:"name"`
			Input json.RawMessage `json:"inputSchema"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(h.exchange(t, "tools", "tools/list", nil), &listed); err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, tool := range listed.Tools {
		if tool.Input == nil {
			t.Fatalf("missing schema for %s", tool.Name)
		}
		names = append(names, tool.Name)
	}
	wantNames := []string{"list_brands", "session_start", "session_status", "session_stop", "open_tab", "list_tabs",
		"close_tab", "navigate", "snapshot", "screenshot", "click", "hover", "drag", "scroll", "fill", "insert_text",
		"press_key", "select_option", "upload_file", "wait_for", "handle_dialog", "request_human_handoff"}
	if !reflect.DeepEqual(names, wantNames) {
		t.Fatalf("tools = %v, want %v", names, wantNames)
	}

	h.exchange(t, "brands", "tools/call", tool("list_brands", nil))
	h.exchange(t, "start", "tools/call", tool("session_start", map[string]any{"brand": "Example"}))
	h.send(t, "wait", "tools/call", tool("wait_for", map[string]any{"tab_id": "tab", "text": "ready"}))
	select {
	case <-waitEntered:
	case <-h.ctx.Done():
		t.Fatal("wait_for never reached the browser")
	}
	h.send(t, "dialog", "tools/call", tool("handle_dialog", map[string]any{"tab_id": "tab", "accept": true}))
	completed := make(map[string]bool)
	for i := 0; i < 2; i++ {
		reply := h.receive(t)
		completed[reply.ID] = true
	}
	if !completed["wait"] || !completed["dialog"] {
		t.Fatalf("missing tool replies: %v", completed)
	}

	var shot struct {
		Content []struct{ Type, Data, MIMEType string }
	}
	data := h.exchange(t, "shot", "tools/call", tool("screenshot", map[string]any{"tab_id": "tab"}))
	if err := json.Unmarshal(data, &shot); err != nil || len(shot.Content) != 1 {
		t.Fatalf("invalid screenshot result %s", data)
	}
	image := shot.Content[0]
	if image.Type != "image" || image.MIMEType != "image/png" || image.Data != "cG5n" {
		t.Fatalf("unexpected image content: %+v", image)
	}

	h.input.Close()
	select {
	case err := <-h.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-h.ctx.Done():
		t.Fatal("MCP did not shut down on EOF")
	}
	mu.Lock()
	defer mu.Unlock()
	wantCalls := []string{"auth", "brands.list", "session.start", "page.wait_for", "dialog.handle", "page.screenshot", "session.stop"}
	if !reflect.DeepEqual(calls, wantCalls) {
		t.Fatalf("browser calls = %v, want %v", calls, wantCalls)
	}
}

func TestMCPProtocol(t *testing.T) {
	for _, version := range []string{"2024-11-05", "2025-11-25"} {
		t.Run(version, func(t *testing.T) { testMCPProtocol(t, version) })
	}
}

func testMCPProtocol(t *testing.T, version string) {
	input := strings.NewReader(
		`{"jsonrpc":"2.0","id":"init","method":"initialize","params":{"protocolVersion":"` + version + `"}}` + "\n" +
			`{"jsonrpc":"2.0","method":"notifications/initialized"}` + "\n" +
			`{"jsonrpc":"2.0","id":"ping","method":"ping"}` + "\n" +
			`{"jsonrpc":"2.0","id":"list","method":"tools/list"}` + "\n")
	var output bytes.Buffer
	if err := mcp.Serve(context.Background(), input, &output, mcp.Options{}); err != nil {
		t.Fatal(err)
	}
	dec := json.NewDecoder(&output)
	var reply mcpReply
	if err := dec.Decode(&reply); err != nil || reply.ID != "init" || reply.Error != nil {
		t.Fatalf("invalid initialize reply: %+v, %v", reply, err)
	}
	var data struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if err := json.Unmarshal(reply.Result, &data); err != nil || data.ProtocolVersion != version {
		t.Fatalf("unexpected initialize result %s", reply.Result)
	}
	for _, id := range []string{"ping", "list"} {
		reply = mcpReply{}
		if err := dec.Decode(&reply); err != nil || reply.ID != id || reply.Error != nil {
			t.Fatalf("invalid %s reply: %+v, %v", id, reply, err)
		}
	}
	if err := dec.Decode(&reply); err != io.EOF {
		t.Fatalf("expected EOF after the list response, got %v", err)
	}
}

func tool(name string, arguments map[string]any) map[string]any {
	return map[string]any{"name": name, "arguments": arguments}
}

type mcpReply struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      string          `json:"id"`
	Result  json.RawMessage `json:"result"`
	Error   *protocol.Error `json:"error"`
}

type harness struct {
	ctx     context.Context
	input   *io.PipeWriter
	encoder *json.Encoder
	serveIn *io.PipeReader
	replies chan mcpReply
	done    chan error
}

func startMCP(t *testing.T) *harness {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	serveIn, input := io.Pipe()
	t.Cleanup(func() {
		cancel()
		input.Close()
		serveIn.Close()
	})
	return &harness{ctx: ctx, input: input, encoder: json.NewEncoder(input), serveIn: serveIn, replies: make(chan mcpReply), done: make(chan error, 1)}
}

func (h *harness) run(t *testing.T) {
	t.Helper()
	output, serveOut := io.Pipe()
	t.Cleanup(func() { output.Close() })
	go func() {
		h.done <- mcp.Serve(h.ctx, h.serveIn, serveOut, mcp.Options{})
		serveOut.Close()
	}()
	go func() {
		defer close(h.replies)
		dec := json.NewDecoder(output)
		for {
			var reply mcpReply
			if err := dec.Decode(&reply); err != nil {
				return
			}
			select {
			case h.replies <- reply:
			case <-h.ctx.Done():
				return
			}
		}
	}()
}

func (h *harness) send(t *testing.T, id, method string, params any) {
	t.Helper()
	req := map[string]any{"jsonrpc": "2.0", "method": method, "params": params}
	if id != "" {
		req["id"] = id
	}
	if err := h.encoder.Encode(req); err != nil {
		t.Fatal(err)
	}
}

func (h *harness) receive(t *testing.T) mcpReply {
	t.Helper()
	select {
	case reply := <-h.replies:
		if reply.JSONRPC != "2.0" || reply.Error != nil {
			t.Fatalf("unexpected MCP reply: %+v", reply)
		}
		var status struct {
			IsError bool `json:"isError"`
		}
		if err := json.Unmarshal(reply.Result, &status); err != nil || status.IsError {
			t.Fatalf("MCP result %s, %v", reply.Result, err)
		}
		return reply
	case <-h.ctx.Done():
		t.Fatal("MCP reply timed out")
		return mcpReply{}
	}
}

func (h *harness) exchange(t *testing.T, id, method string, params any) json.RawMessage {
	t.Helper()
	h.send(t, id, method, params)
	reply := h.receive(t)
	if reply.ID != id {
		t.Fatalf("reply ID = %q, want %q", reply.ID, id)
	}
	return reply.Result
}
