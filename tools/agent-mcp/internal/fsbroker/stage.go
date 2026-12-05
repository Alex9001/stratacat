// Package fsbroker copies regular files from a browser session's upload root.
package fsbroker

import (
	"errors"
	"path/filepath"
	"strings"
	"unicode"
)

const DefaultMaxSize = 256 << 20

type StagedAsset struct {
	AssetID    string `json:"asset_id"`
	StagedPath string `json:"staged_path"`
	Name       string `json:"name"`
	Size       int64  `json:"size"`
	SHA256     string `json:"sha256"`
}

func StageFile(rootDir, relOrAbsPath, destDir string) (*StagedAsset, error) {
	return StageFileWithLimit(rootDir, relOrAbsPath, destDir, DefaultMaxSize)
}

func relativePath(root, path string) (string, error) {
	for _, part := range strings.Split(path, "/") {
		if part == ".." {
			return "", errors.New("parent traversal is not allowed")
		}
	}
	if filepath.IsAbs(path) {
		var err error
		path, err = filepath.Rel(root, path)
		if err != nil {
			return "", err
		}
	}
	path = filepath.Clean(path)
	if path == "." || path == ".." || strings.HasPrefix(path, "../") {
		return "", errors.New("file must be beneath the upload root")
	}
	return path, nil
}

func safeName(path string) string {
	name := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || r == '\\' || r == unicode.ReplacementChar {
			return '_'
		}
		return r
	}, filepath.Base(path))
	return name
}
