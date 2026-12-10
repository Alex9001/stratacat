package client_test

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"brandbrowser-agent/internal/client"
	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/testserver"
)

func TestDiscoveryAndAuthentication(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	auth := make(chan string, 2)
	handler := func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			auth <- r.String("token")
			return map[string]any{"ok": true, "server_version": "1.0", "capabilities": []string{}}, nil
		case "brands.list":
			return map[string]any{"brands": []string{"example"}}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected method"}
	}
	socket := testserver.Start(t, runtimeDir, "aaaaaaaa", "example", handler)
	other := testserver.Start(t, runtimeDir, "bbbbbbbb", "other", handler)

	if _, err := (client.Target{}).Resolve(); err == nil || !strings.Contains(err.Error(), "multiple live") {
		t.Fatalf("ambiguous discovery = %v", err)
	}
	for _, profile := range []string{"example", "aaaaaaaa"} {
		found, err := (client.Target{Profile: profile}).Resolve()
		if err != nil || found.Address() != socket {
			t.Fatalf("profile discovery returned %+v, %v", found, err)
		}
	}
	if runtime.GOOS != "windows" {
		if err := os.Chmod(strings.TrimSuffix(other, ".sock")+".json", 0644); err != nil {
			t.Fatal(err)
		}
		if _, err := (client.Target{Profile: "other"}).Resolve(); err == nil {
			t.Fatal("discovered a publicly readable token file")
		}
		if err := os.Chmod(filepath.Join(runtimeDir, "bb"), 0755); err != nil {
			t.Fatal(err)
		}
		if _, err := (client.Target{Profile: "example"}).Resolve(); err == nil {
			t.Fatal("discovered a profile in a public socket directory")
		}
		if err := os.Chmod(filepath.Join(runtimeDir, "bb"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, token := range []string{"", "session-token"} {
		conn, err := client.Connect(ctx, client.Target{Socket: socket}, token)
		if err != nil {
			t.Fatal(err)
		}
		var result struct{ Brands []string }
		err = conn.Call(ctx, "brands.list", nil, &result)
		conn.Close()
		if err != nil || len(result.Brands) != 1 || result.Brands[0] != "example" {
			t.Fatalf("brands.list returned %+v, %v", result, err)
		}
		want := token
		if want == "" {
			want = "bootstrap-token"
		}
		if got := <-auth; got != want {
			t.Errorf("auth token = %q, want %q", got, want)
		}
	}
}

func TestDiscoveryRejectsWrongPeerPID(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("requires SO_PEERCRED")
	}
	dir := testserver.Runtime(t)
	socket := testserver.Start(t, dir, "cccccccc", "wrong-peer", func(testserver.Request) (any, *protocol.Error) {
		return map[string]bool{"ok": true}, nil
	})
	path := strings.TrimSuffix(socket, ".sock") + ".json"
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var record map[string]any
	if err := json.Unmarshal(data, &record); err != nil {
		t.Fatal(err)
	}
	record["pid"] = os.Getppid()
	data, err = json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := (client.Target{Profile: "wrong-peer"}).Resolve(); err == nil {
		t.Fatal("advertised a socket owned by a different live process")
	}
	if _, err := (client.Target{Socket: socket}).Resolve(); err == nil {
		t.Fatal("resolved an explicit socket owned by a different live process")
	}
	if conn, err := client.Connect(context.Background(), client.Target{Socket: socket}, ""); err == nil {
		conn.Close()
		t.Fatal("authenticated to the wrong socket peer")
	}
}
