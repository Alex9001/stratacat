package control

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

func openDirectory(path string, create bool) (*controlDir, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	links := 0
	dir, err := walkDirectory(nil, absolute, create, true, &links)
	if err != nil {
		return nil, err
	}
	if _, err := dir.check(); err != nil {
		dir.file.Close()
		return nil, err
	}
	return dir, nil
}

// Consume parent and return an open handle to the verified target. Walk
// readlink results component by component so nested links and ".." receive
// the same checks as the original path.
func walkDirectory(parent *controlDir, path string, create, leaf bool, links *int) (*controlDir, error) {
	if filepath.IsAbs(path) {
		if parent != nil {
			parent.file.Close()
		}
		volume := filepath.VolumeName(path)
		root := volume + string(filepath.Separator)
		file, err := os.Open(root)
		if err != nil {
			return nil, err
		}
		info, err := file.Stat()
		if err != nil || !info.IsDir() || !safeDirectoryMode(info, false) {
			file.Close()
			return nil, errors.New("unsafe control directory: " + root)
		}
		parent = &controlDir{file: file, realPath: root, path: directoryPath(file, root), system: rootOwned(info)}
		path = path[len(volume):]
	}
	parts := strings.FieldsFunc(filepath.ToSlash(path), func(r rune) bool { return r == '/' })
	for i, name := range parts {
		if name == "." {
			continue
		}
		final := leaf && i == len(parts)-1
		// Preserve ".." in the descriptor-relative path until the OS resolves it.
		sep := string(filepath.Separator)
		next := strings.TrimSuffix(parent.path, sep) + sep + name
		realPath := filepath.Join(parent.realPath, name)
		info, err := os.Lstat(next)
		if create && errors.Is(err, os.ErrNotExist) {
			if err = os.Mkdir(next, 0700); err == nil || errors.Is(err, os.ErrExist) {
				info, err = os.Lstat(next)
			}
		}
		if err != nil {
			parent.file.Close()
			return nil, err
		}
		if !final && info.Mode()&os.ModeSymlink != 0 && parent.system && rootOwned(info) && *links < 40 {
			target, err := os.Readlink(next)
			if err != nil {
				parent.file.Close()
				return nil, err
			}
			(*links)++
			parent, err = walkDirectory(parent, target, false, false, links)
			if err != nil {
				return nil, err
			}
			if !parent.system {
				parent.file.Close()
				return nil, errors.New("untrusted system directory link: " + realPath)
			}
			continue
		}
		if !info.IsDir() || !safeDirectoryMode(info, final) {
			parent.file.Close()
			return nil, errors.New("unsafe control directory: " + realPath)
		}
		child, err := openChildDirectory(next)
		parent.file.Close()
		if err != nil {
			return nil, err
		}
		actual, err := child.Stat()
		if err != nil || !os.SameFile(info, actual) || !safeDirectoryMode(actual, final) {
			child.Close()
			return nil, errors.New("control directory changed")
		}
		parent = &controlDir{file: child, realPath: realPath, path: directoryPath(child, realPath), system: parent.system && rootOwned(actual)}
	}
	return parent, nil
}
