//go:build unix

package control

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
)

func TestTrustedSystemAncestor(t *testing.T) {
	link := "/var/run"
	if runtime.GOOS == "darwin" {
		link = "/tmp"
	}
	info, err := os.Lstat(link)
	if err != nil || info.Mode()&os.ModeSymlink == 0 || !rootOwned(info) {
		t.Skip("requires a root-owned system symlink")
	}
	links := 0
	parent, err := walkDirectory(nil, link, false, false, &links)
	if err != nil {
		t.Fatal(err)
	}
	defer parent.file.Close()
	expected, err := filepath.EvalSymlinks(link)
	if err != nil || parent.realPath != expected {
		t.Fatalf("resolved ancestor %q, want %q (%v)", parent.realPath, expected, err)
	}
	if dir, err := openDirectory(link, false); err == nil {
		dir.file.Close()
		t.Fatal("accepted the same symlink as the final directory")
	}
}

func TestRejectUnsafeAncestor(t *testing.T) {
	base := t.TempDir()
	if err := os.Chmod(base, 0777); err != nil {
		t.Fatal(err)
	}
	if dir, err := openDirectory(filepath.Join(base, "work"), true); err == nil {
		dir.file.Close()
		t.Fatal("accepted a writable non-sticky ancestor")
	}
	if os.Geteuid() != 0 {
		link := filepath.Join(t.TempDir(), "link")
		if err := os.Symlink(t.TempDir(), link); err != nil {
			t.Fatal(err)
		}
		if dir, err := openDirectory(filepath.Join(link, "work"), true); err == nil {
			dir.file.Close()
			t.Fatal("accepted a user-owned ancestor symlink")
		}
	}
}

func TestWireproxyChildReceivesCanonicalPath(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip(err)
	}
	if err != nil {
		t.Fatal(err)
	}
	listener.Close()
	dir := t.TempDir()
	binary := filepath.Join(dir, "test-wireproxy")
	capture := filepath.Join(dir, "argv")
	t.Setenv("BRIDGE_TEST_CAPTURE", capture)
	if err := os.WriteFile(binary, []byte("#!/bin/sh\ntest -r \"$2\" && printf '%s' \"$2\" > \"$BRIDGE_TEST_CAPTURE\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	manager, err := NewManager(ManagerConfig{WorkDir: dir, WireproxyPath: binary})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	defer manager.Close(ctx)
	_, err = manager.StartTunnel(ctx, StartTunnelRequest{ID: "wg", Type: "wireguard", Config: validWireGuardForManager()})
	if err != nil {
		t.Fatal(err)
	}
	path, err := os.ReadFile(capture)
	if err != nil {
		t.Fatal(err)
	}
	root, err := filepath.EvalSymlinks(dir)
	if err != nil || string(path) != filepath.Join(root, "wg.wireproxy.conf") || strings.HasPrefix(string(path), "/proc/") {
		t.Fatalf("unexpected child path %q (%v)", path, err)
	}
}
