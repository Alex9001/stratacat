package fsbroker

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// O_NOFOLLOW_ANY makes XNU reject symlinks in every path component (including
// the final component); combining it with O_NOFOLLOW causes XNU to return EINVAL.
const darwinNoFollow = 0x20000000

func StageFileWithLimit(rootDir, path, destDir string, maxSize int64) (*StagedAsset, error) {
	root, dest, err := stagingDirectories(rootDir, path, destDir, maxSize)
	if err != nil {
		return nil, err
	}
	root, dest = darwinSystemPath(root), darwinSystemPath(dest)
	rel, err := relativePath(root, darwinSystemPath(path))
	if err != nil {
		return nil, err
	}
	source := filepath.Join(root, rel)
	// O_NONBLOCK allows Fstat to reject a FIFO without waiting for a writer.
	fd, err := syscall.Open(source, syscall.O_RDONLY|syscall.O_CLOEXEC|syscall.O_NONBLOCK|darwinNoFollow, 0)
	if err != nil {
		return nil, fmt.Errorf("open upload without following symlinks: %w", err)
	}
	src := os.NewFile(uintptr(fd), source)
	defer src.Close()

	var info syscall.Stat_t
	if err := syscall.Fstat(fd, &info); err != nil {
		return nil, err
	}
	if info.Mode&syscall.S_IFMT != syscall.S_IFREG || info.Nlink != 1 {
		return nil, errors.New("upload source must be a regular file with exactly one hard link")
	}
	if info.Size > maxSize {
		return nil, fmt.Errorf("upload exceeds %d bytes", maxSize)
	}

	destFD, err := openDarwinStageDirectory(dest)
	if err != nil {
		return nil, fmt.Errorf("open staging directory: %w", err)
	}
	defer syscall.Close(destFD)
	if err := syscall.Fstat(destFD, &info); err != nil {
		return nil, err
	}
	if info.Uid != uint32(os.Getuid()) || info.Mode&07777 != 0700 {
		return nil, errors.New("staging directory must be owned by this user with mode 0700")
	}
	return copyStagedFile(src, dest, safeName(rel), maxSize, darwinNoFollow)
}

// macOS exposes these system directories via top-level aliases. Map just
// those components so the kernel can reject every other symlink in the path.
func darwinSystemPath(path string) string {
	top, _, _ := strings.Cut(strings.TrimLeft(path, "/"), "/")
	if filepath.IsAbs(path) && (top == "tmp" || top == "var") {
		return "/private/" + strings.TrimLeft(path, "/")
	}
	return path
}

func openDarwinStageDirectory(path string) (int, error) {
	const flags = syscall.O_RDONLY | syscall.O_DIRECTORY | syscall.O_CLOEXEC | darwinNoFollow
	fd, err := syscall.Open(path, flags, 0)
	if !errors.Is(err, os.ErrNotExist) {
		return fd, err
	}
	parent := filepath.Dir(path)
	if parent == path {
		return -1, err
	}
	parentFD, err := openDarwinStageDirectory(parent)
	if err != nil {
		return -1, err
	}
	defer syscall.Close(parentFD)
	if err := os.Mkdir(path, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return -1, err
	}
	return syscall.Open(path, flags, 0)
}
