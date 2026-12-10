//go:build darwin || windows

package fsbroker

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
)

func stagingDirectories(rootDir, path, destDir string, maxSize int64) (root, dest string, err error) {
	if rootDir == "" || path == "" || destDir == "" {
		return "", "", errors.New("root, path, and destination are required")
	}
	if maxSize <= 0 || maxSize == math.MaxInt64 {
		return "", "", errors.New("invalid staging size limit")
	}
	root, err = filepath.Abs(rootDir)
	if err != nil {
		return "", "", err
	}
	dest, err = filepath.Abs(destDir)
	return root, dest, err
}

func copyStagedFile(src *os.File, dest, name string, maxSize int64, openFlags int) (*StagedAsset, error) {
	var randomID [16]byte
	if _, err := rand.Read(randomID[:]); err != nil {
		return nil, err
	}
	id := hex.EncodeToString(randomID[:])
	dir := filepath.Join(dest, id)
	if err := os.Mkdir(dir, 0700); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, name)
	keep := false
	defer func() {
		if !keep {
			os.Remove(dir)
		}
	}()
	out, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL|openFlags, 0600)
	if err != nil {
		return nil, err
	}
	defer func() {
		if !keep {
			os.Remove(path)
		}
	}()
	hash := sha256.New()
	size, copyErr := io.Copy(io.MultiWriter(out, hash), io.LimitReader(src, maxSize+1))
	if err := errors.Join(copyErr, out.Close()); err != nil {
		return nil, fmt.Errorf("copy upload: %w", err)
	}
	if size > maxSize {
		return nil, fmt.Errorf("upload exceeds %d bytes", maxSize)
	}
	keep = true
	return &StagedAsset{
		AssetID: id, StagedPath: path, Name: name, Size: size,
		SHA256: hex.EncodeToString(hash.Sum(nil)),
	}, nil
}
