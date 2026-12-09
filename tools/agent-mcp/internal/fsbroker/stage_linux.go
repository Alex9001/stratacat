//go:build linux && (amd64 || arm64)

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
	"syscall"
	"unsafe"
)

const (
	sysOpenat2        = 437
	resolveNoSymlinks = 0x04
	resolveBeneath    = 0x08
	dirFlags          = syscall.O_RDONLY | syscall.O_DIRECTORY | syscall.O_CLOEXEC | syscall.O_NOFOLLOW
	atRemoveDir       = 0x200
)

type openHow struct {
	Flags, Mode, Resolve uint64
}

func StageFileWithLimit(rootDir, path, destDir string, maxSize int64) (*StagedAsset, error) {
	if rootDir == "" || path == "" || destDir == "" {
		return nil, errors.New("root, path, and destination are required")
	}
	if maxSize <= 0 || maxSize == math.MaxInt64 {
		return nil, errors.New("invalid staging size limit")
	}

	root, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, err
	}
	rel, err := relativePath(root, path)
	if err != nil {
		return nil, err
	}
	slash, err := syscall.Open("/", dirFlags, 0)
	if err != nil {
		return nil, err
	}
	defer syscall.Close(slash)
	rootPath, err := filepath.Rel("/", root)
	if err != nil {
		return nil, err
	}
	rootFD, err := openBeneath(slash, rootPath, dirFlags)
	if err != nil {
		return nil, fmt.Errorf("open upload root: %w", err)
	}
	defer syscall.Close(rootFD)

	// O_NONBLOCK lets Fstat reject FIFOs without waiting for a writer.
	srcFD, err := openBeneath(rootFD, rel, syscall.O_RDONLY|syscall.O_CLOEXEC|syscall.O_NONBLOCK)
	if err != nil {
		return nil, err
	}
	src := os.NewFile(uintptr(srcFD), rel)
	defer src.Close()

	var info syscall.Stat_t
	if err := syscall.Fstat(int(src.Fd()), &info); err != nil {
		return nil, err
	}
	if info.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return nil, errors.New("upload source must be a regular file")
	}
	if info.Nlink != 1 {
		return nil, errors.New("upload source must have exactly one hard link")
	}
	if info.Size > maxSize {
		return nil, fmt.Errorf("upload exceeds %d bytes", maxSize)
	}

	dest, err := filepath.Abs(destDir)
	if err != nil {
		return nil, err
	}
	destFD, err := openDestination(dest)
	if err != nil {
		return nil, err
	}
	defer syscall.Close(destFD)

	var randomID [16]byte
	if _, err := rand.Read(randomID[:]); err != nil {
		return nil, err
	}
	id := hex.EncodeToString(randomID[:])
	if err := syscall.Mkdirat(destFD, id, 0700); err != nil {
		return nil, err
	}
	keep := false
	defer func() {
		if !keep {
			// The directory was created here and is anchored to the verified parent.
			name, _ := syscall.BytePtrFromString(id)
			syscall.Syscall(syscall.SYS_UNLINKAT, uintptr(destFD), uintptr(unsafe.Pointer(name)), atRemoveDir)
		}
	}()

	assetFD, err := syscall.Openat(destFD, id, dirFlags, 0)
	if err != nil {
		return nil, err
	}
	defer syscall.Close(assetFD)

	name := safeName(rel)
	fd, err := syscall.Openat(assetFD, name, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0600)
	if err != nil {
		return nil, err
	}
	defer func() {
		if !keep {
			syscall.Unlinkat(assetFD, name)
		}
	}()

	out := os.NewFile(uintptr(fd), name)
	hash := sha256.New()
	size, copyErr := io.Copy(io.MultiWriter(out, hash), io.LimitReader(src, maxSize+1))
	closeErr := out.Close()
	if err := errors.Join(copyErr, closeErr); err != nil {
		return nil, fmt.Errorf("copy upload: %w", err)
	}
	if size > maxSize {
		return nil, fmt.Errorf("upload exceeds %d bytes", maxSize)
	}
	keep = true
	return &StagedAsset{
		AssetID: id, StagedPath: filepath.Join(dest, id, name),
		Name: name, Size: size, SHA256: hex.EncodeToString(hash.Sum(nil)),
	}, nil
}

func openBeneath(rootFD int, path string, flags int) (int, error) {
	name, err := syscall.BytePtrFromString(path)
	if err != nil {
		return -1, err
	}
	how := openHow{
		Flags:   uint64(flags),
		Resolve: resolveBeneath | resolveNoSymlinks,
	}
	fd, _, errno := syscall.Syscall6(sysOpenat2, uintptr(rootFD), uintptr(unsafe.Pointer(name)),
		uintptr(unsafe.Pointer(&how)), unsafe.Sizeof(how), 0, 0)
	if errno != 0 {
		return -1, fmt.Errorf("open upload with openat2: %w", errno)
	}
	return int(fd), nil
}

func openDestination(path string) (int, error) {
	if err := os.MkdirAll(path, 0700); err != nil {
		return -1, fmt.Errorf("create staging directory: %w", err)
	}
	fd, err := syscall.Open(path, dirFlags, 0)
	if err != nil {
		return -1, fmt.Errorf("open staging directory: %w", err)
	}
	var info syscall.Stat_t
	if err := syscall.Fstat(fd, &info); err != nil {
		syscall.Close(fd)
		return -1, err
	}
	if info.Uid != uint32(os.Getuid()) || info.Mode&07777 != 0700 {
		syscall.Close(fd)
		return -1, errors.New("staging directory must be owned by this user with mode 0700")
	}
	return fd, nil
}
