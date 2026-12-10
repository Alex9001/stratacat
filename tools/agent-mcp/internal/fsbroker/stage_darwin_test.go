package fsbroker

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestStageDarwinSystemAliases(t *testing.T) {
	for _, systemDir := range []string{"/tmp", "/var/tmp"} {
		t.Run(systemDir, func(t *testing.T) {
			base, err := os.MkdirTemp(systemDir, "stage-test-")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { os.RemoveAll(base) })
			root := filepath.Join(base, "root")
			if err := os.Mkdir(root, 0700); err != nil {
				t.Fatal(err)
			}
			source := filepath.Join(root, "file")
			if err := os.WriteFile(source, []byte("content"), 0600); err != nil {
				t.Fatal(err)
			}
			dest := filepath.Join(base, "staging", "out")
			asset, err := StageFile(root, "/private"+source, dest)
			if err != nil {
				t.Fatal(err)
			}
			data, err := os.ReadFile(asset.StagedPath)
			if err != nil || string(data) != "content" {
				t.Fatalf("staged bytes = %q, %v", data, err)
			}
			if err := os.Symlink(root, filepath.Join(root, "link")); err != nil {
				t.Fatal(err)
			}
			if _, err := StageFile(root, "link/file", dest); err == nil {
				t.Fatal("accepted a symlink in the upload root")
			}
			link := filepath.Join(dest, "link")
			if err := os.Symlink(root, link); err != nil {
				t.Fatal(err)
			}
			if _, err := StageFile(root, source, filepath.Join(link, "escaped")); err == nil {
				t.Fatal("accepted a symlink in the staging directory")
			}
			if _, err := os.Stat(filepath.Join(root, "escaped")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("staging created a directory through a symlink: %v", err)
			}
		})
	}
}
