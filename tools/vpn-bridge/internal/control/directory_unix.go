//go:build unix

package control

import (
	"os"
	"syscall"
)

func openChildDirectory(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
}

func (d *controlDir) chmodPrivate() error { return d.file.Chmod(0o700) }

func safeDirectoryMode(info os.FileInfo, leaf bool) bool {
	uid := info.Sys().(*syscall.Stat_t).Uid
	owned := uid == uint32(os.Geteuid())
	if !owned && uid != 0 {
		return false
	}
	// A sticky ancestor such as /tmp protects the checked child from rename.
	return info.Mode().Perm()&0022 == 0 || (!leaf && info.Mode()&os.ModeSticky != 0)
}

func rootOwned(info os.FileInfo) bool { return info.Sys().(*syscall.Stat_t).Uid == 0 }
