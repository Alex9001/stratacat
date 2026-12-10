//go:build windows

package client

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

func defaultDiscoveryDir() string {
	base, err := os.UserCacheDir()
	if err != nil {
		return ""
	}
	return filepath.Join(base, "bb")
}

func openDiscovery(path string) (*os.File, error) {
	before, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !validDiscoveryFile(before) {
		return nil, fmt.Errorf("discovery record must be a regular file: %s", path)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	after, err := f.Stat()
	if err == nil && (!validDiscoveryFile(after) || !os.SameFile(before, after)) {
		err = fmt.Errorf("discovery record changed while opening: %s", path)
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func validDiscoveryFile(info os.FileInfo) bool {
	return info.Mode().IsRegular() && !isReparsePoint(info)
}

func checkDiscoveryPID(pid int) error {
	process, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	return process.Release()
}

func verifyPrivateDir(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() || isReparsePoint(info) {
		return fmt.Errorf("discovery path must be a directory without a reparse point: %s", path)
	}
	return nil
}

func verifySocket(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	// Go reports AF_UNIX reparse points as sockets and symlinks as links.
	if info.Mode().Type() != os.ModeSocket {
		return fmt.Errorf("agent socket must be a Unix socket: %s", path)
	}
	return nil
}

func isReparsePoint(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Win32FileAttributeData)
	return !ok || stat.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0
}
