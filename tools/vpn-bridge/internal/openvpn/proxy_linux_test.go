package openvpn

import (
	"io"
	"strings"
	"testing"
	"time"
)

func TestProxyPipe(t *testing.T) {
	const settings = `{"Device":"tun123","DNS":"10.2.0.1","Username":"abc","Password":"xyz"}`
	if _, _, err := readProxySettings(strings.NewReader(strings.Repeat(" ", 4096) + settings + "\n")); err == nil {
		t.Fatal("oversized settings")
	}
	r, w := io.Pipe()
	defer w.Close()
	// The first command is delivered in the same write as the bounded line.
	go func() { _, _ = io.WriteString(w, settings+"\nR") }()
	server, input, err := readProxySettings(r)
	if err != nil {
		t.Fatal(err)
	}
	if !server.KillSwitchTripped() {
		t.Fatal("proxy starts open")
	}
	done := make(chan struct{})
	go func() { defer close(done); controlProxy(input, server) }()
	check := func(tripped bool) {
		t.Helper()
		until := time.Now().Add(time.Second)
		for server.KillSwitchTripped() != tripped && time.Now().Before(until) {
			time.Sleep(time.Millisecond)
		}
		if server.KillSwitchTripped() != tripped {
			t.Fatal("control state", tripped)
		}
	}
	check(false)
	if _, err := io.WriteString(w, strings.Repeat("R", 8192)+"K"); err != nil {
		t.Fatal(err)
	}
	check(true)
	if _, err := io.WriteString(w, "R"); err != nil {
		t.Fatal(err)
	}
	check(false)
	w.Close()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("proxy ignored EOF")
	}
}
