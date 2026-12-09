//go:build !linux

package control

import "os"

func directoryPath(_ *os.File, path string) string { return path }
