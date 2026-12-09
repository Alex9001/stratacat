//go:build unix

package control

import (
	"os"
	"path/filepath"
	"runtime"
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
