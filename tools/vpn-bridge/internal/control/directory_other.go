//go:build !unix

package control

import "os"

func openChildDirectory(path string) (*os.File, error) { return os.Open(path) }

// Non-Unix profile directories inherit the account's filesystem ACL.
func (d *controlDir) chmodPrivate() error { return nil }

func safeDirectoryMode(os.FileInfo, bool) bool { return true }

func rootOwned(os.FileInfo) bool { return false }
