//go:build linux && (amd64 || arm64)

package fsbroker

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestStageFile(t *testing.T) {
	base := t.TempDir()
	root, dest := filepath.Join(base, "root"), filepath.Join(base, "staged")
	mkdir(t, filepath.Join(root, "nested"), 0700)
	content := []byte("content\x00of a file")
	for _, path := range []string{"report 1.csv", filepath.Join(root, "nested", "Résumé.txt")} {
		source := path
		if !filepath.IsAbs(source) {
			source = filepath.Join(root, source)
		}
		if err := os.WriteFile(source, content, 0600); err != nil {
			t.Fatal(err)
		}
		asset, err := StageFile(root, path, dest)
		if err != nil {
			t.Fatal(err)
		}
		name := filepath.Base(path)
		if asset.AssetID == "" || asset.StagedPath != filepath.Join(dest, asset.AssetID, name) ||
			asset.Name != name || asset.Size != int64(len(content)) || asset.SHA256 != fmt.Sprintf("%x", sha256.Sum256(content)) {
			t.Fatalf("unexpected staged metadata: %+v", asset)
		}
		data, err := os.ReadFile(asset.StagedPath)
		if err != nil || string(data) != string(content) {
			t.Fatalf("staged bytes = %q, %v", data, err)
		}
		for path, mode := range map[string]os.FileMode{dest: 0700, filepath.Dir(asset.StagedPath): 0700, asset.StagedPath: 0600} {
			info, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			if info.Mode().Perm() != mode {
				t.Errorf("%s mode = %04o, want %04o", path, info.Mode().Perm(), mode)
			}
		}
	}
}

func TestStageRejectsUnsafeSources(t *testing.T) {
	base := t.TempDir()
	root, dest := filepath.Join(base, "root"), filepath.Join(base, "out")
	mkdir(t, root, 0700)
	mkdir(t, filepath.Join(root, "directory"), 0700)
	mkdir(t, filepath.Join(base, "outside"), 0700)
	outsideFile := filepath.Join(base, "outside", "file")
	if err := os.WriteFile(outsideFile, []byte("outside"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "regular"), []byte("inside"), 0600); err != nil {
		t.Fatal(err)
	}
	for name, path := range map[string]string{
		"link-file": outsideFile, "link-directory": filepath.Dir(outsideFile),
		"internal-link": "regular",
	} {
		if err := os.Symlink(path, filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Link(outsideFile, filepath.Join(root, "hard-link")); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(filepath.Join(root, "fifo"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{
		"../outside/file", "directory/../regular", outsideFile, "link-file",
		"link-directory/file", "internal-link", "directory", "fifo", "hard-link",
	} {
		t.Run(path, func(t *testing.T) {
			if asset, err := StageFile(root, path, dest); err == nil {
				t.Errorf("staged unsafe source: %+v", asset)
			}
		})
	}
	if _, err := os.Stat(dest); !os.IsNotExist(err) {
		t.Fatalf("invalid sources created staging directory: %v", err)
	}
	if err := os.Symlink(root, filepath.Join(base, "root-link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(base, filepath.Join(base, "parent-link")); err != nil {
		t.Fatal(err)
	}
	if _, err := StageFile(filepath.Join(base, "parent-link", "root"), "regular", dest); err == nil {
		t.Fatal("staged through a symlink in the upload root path")
	}
	if _, err := StageFile(filepath.Join(base, "root-link")+"/", "regular", dest); err == nil {
		t.Fatal("staged through a symlink upload root")
	}
}

func TestStageLimitAndDestination(t *testing.T) {
	base := t.TempDir()
	if err := os.WriteFile(filepath.Join(base, "file"), []byte("long"), 0600); err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(base, "out")
	if _, err := StageFileWithLimit(base, "file", dest, 3); err == nil {
		t.Fatal("staged a file over the size limit")
	}
	mkdir(t, dest, 0755)
	if _, err := StageFile(base, "file", dest); err == nil {
		t.Fatal("accepted a public staging directory")
	}
	if err := os.Chmod(dest, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := StageFileWithLimit(base, "file", dest, 4); err != nil {
		t.Fatalf("rejected a file at the size limit: %v", err)
	}
}

func mkdir(t *testing.T, path string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(path, mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
}
