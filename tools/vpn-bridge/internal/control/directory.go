package control

import (
	"errors"
	"os"
)

type controlDir struct {
	file     *os.File
	path     string
	realPath string
	system   bool // All traversed components are trusted system directories.
}

func (d *controlDir) check() (os.FileInfo, error) {
	info, err := d.file.Stat()
	if err != nil {
		return nil, err
	}
	current, err := os.Lstat(d.realPath)
	if err != nil || !os.SameFile(current, info) || !info.IsDir() || !safeDirectoryMode(info, true) {
		return nil, errors.New("unsafe control directory")
	}
	return info, nil
}
