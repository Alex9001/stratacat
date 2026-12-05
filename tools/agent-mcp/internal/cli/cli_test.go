package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/testserver"
)

func TestUploadArguments(t *testing.T) {
	tool, _ := browser.Lookup("upload_file")
	fs := flag.NewFlagSet("upload", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	args := []string{"--tab", "tab", "e8", "--path", `["literal-file"]`, "--paths", `["another,file"]`}
	params, _, err := commandArgs(fs, args, commands["upload"], tool)
	if err != nil {
		t.Fatal(err)
	}
	var paths []string
	if err := json.Unmarshal(params["paths"], &paths); err != nil ||
		!reflect.DeepEqual(paths, []string{`["literal-file"]`, "another,file"}) {
		t.Fatalf("paths = %v, %v", paths, err)
	}
}

func TestSessionCache(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	t.Setenv("BRANDBROWSER_AGENT_SOCK", "")
	first := cachedSession{SessionHandle: browser.SessionHandle{ID: "first", Token: "token-1"}, Socket: "/first.sock"}
	second := cachedSession{SessionHandle: browser.SessionHandle{ID: "second", Token: "token-2"}, Socket: "/second.sock"}
	for _, handle := range []cachedSession{first, second} {
		if err := saveSession(handle); err != nil {
			t.Fatal(err)
		}
	}
	if err := clearSession(first.ID, first.Socket); err != nil {
		t.Fatal(err)
	}
	var opts options
	if err := opts.useCachedSession(); err != nil || opts.session != second.SessionHandle || opts.target.Socket != second.Socket {
		t.Fatalf("cached handle selection failed: %+v, %v", opts, err)
	}
	if err := clearSession(second.ID, second.Socket); err != nil {
		t.Fatal(err)
	}
	opts = options{}
	if err := opts.useCachedSession(); err != nil || opts.session.ID != "" {
		t.Fatalf("stopped session was restored: %+v, %v", opts, err)
	}
}

func TestCLISessionRoundTrips(t *testing.T) {
	runtime := testserver.Runtime(t)
	cache := t.TempDir()
	t.Setenv("XDG_CACHE_HOME", cache)
	t.Setenv("BRANDBROWSER_SESSION", "")
	t.Setenv("BRANDBROWSER_SESSION_TOKEN", "")
	cachePath := filepath.Join(cache, "brandbrowser-agent", "session.json")

	var mu sync.Mutex
	var auth []string
	var methods []string
	socket := testserver.Start(t, runtime, "aaaaaaaa", "example", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		methods = append(methods, r.Method)
		if r.Method == "auth" {
			auth = append(auth, r.String("token"))
			return map[string]bool{"ok": true}, nil
		}
		if r.Method == "session.start" && r.String("brand") == "Example" {
			return map[string]string{"session_id": "job", "session_token": "job-token"}, nil
		}
		if r.String("session_id") != "job" {
			return nil, &protocol.Error{Code: -32602, Message: "missing session"}
		}
		switch r.Method {
		case "input.click":
			if r.String("ref") == "e7" && r.String("tab_id") == "tab-1" {
				return map[string]string{"outcome": "clicked"}, nil
			}
		case "file.upload":
			var paths []string
			if err := json.Unmarshal(r.Params["paths"], &paths); err == nil &&
				reflect.DeepEqual(paths, []string{"nested/a,b.txt", "file.txt"}) && r.String("ref") == "e8" {
				return map[string]string{"outcome": "uploaded"}, nil
			}
		case "page.screenshot":
			return map[string]string{"mime_type": "image/webp", "data_base64": "V0VCUA=="}, nil
		case "session.stop":
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected browser request"}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	invoke := func(args ...string) string {
		t.Helper()
		var out, stderr bytes.Buffer
		if code := Run(ctx, args, strings.NewReader(""), &out, &stderr); code != 0 || stderr.Len() != 0 {
			t.Fatalf("%v exit = %d, stderr = %s", args, code, &stderr)
		}
		return out.String()
	}
	discovered := invoke("discover", "--profile", "example", "--json")
	if !strings.Contains(discovered, socket) || strings.Contains(discovered, "bootstrap-token") {
		t.Fatalf("unexpected discover output: %s", discovered)
	}
	started := invoke("--profile", "example", "session", "start", "Example")
	if !strings.Contains(started, "job-token") {
		t.Fatalf("missing session handle: %s", started)
	}
	stat, err := os.Stat(cachePath)
	if err != nil {
		t.Fatal(err)
	}
	if stat.Mode().Perm() != 0600 {
		t.Fatalf("cache permissions = %04o", stat.Mode().Perm())
	}
	if got := invoke("click", "tab-1", "e7", "--json"); got != "{\"outcome\":\"clicked\"}\n" {
		t.Fatalf("click output = %q", got)
	}
	if got := invoke("upload", "--tab", "tab-1", "e8", "--path", "nested/a,b.txt", "--path=file.txt", "--json"); got != "{\"outcome\":\"uploaded\"}\n" {
		t.Fatalf("upload output = %q", got)
	}
	image := filepath.Join(cache, "shot.webp")
	invoke("screenshot", "tab-1", "-o", image)
	data, err := os.ReadFile(image)
	if err != nil || string(data) != "WEBP" {
		t.Fatalf("screenshot file = %q, %v", data, err)
	}
	invoke("session", "stop")
	if _, err := os.Stat(cachePath); !os.IsNotExist(err) {
		t.Fatalf("session cache survived stop: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	wantAuth := []string{"bootstrap-token", "job-token", "job-token", "job-token", "job-token"}
	if !reflect.DeepEqual(auth, wantAuth) {
		t.Fatalf("auth = %v, want %v", auth, wantAuth)
	}
	wantMethods := []string{"auth", "session.start", "auth", "input.click", "auth", "file.upload", "auth",
		"page.screenshot", "auth", "session.stop"}
	if !reflect.DeepEqual(methods, wantMethods) {
		t.Fatalf("browser methods = %v, want %v", methods, wantMethods)
	}
}
