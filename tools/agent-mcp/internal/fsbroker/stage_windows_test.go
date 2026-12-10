package fsbroker

import (
	"os"
	"path/filepath"
	"testing"
)

func TestStageWindowsSharesSourceWithWriter(t *testing.T) {
	root := t.TempDir()
	source, err := os.Create(filepath.Join(root, "file"))
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	if _, err := source.WriteString("content"); err != nil {
		t.Fatal(err)
	}
	asset, err := StageFile(root, "file", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(asset.StagedPath)
	if err != nil || string(data) != "content" {
		t.Fatalf("staged bytes = %q, %v", data, err)
	}
}
