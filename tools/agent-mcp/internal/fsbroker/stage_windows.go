package fsbroker

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

func StageFileWithLimit(rootDir, path, destDir string, maxSize int64) (*StagedAsset, error) {
	root, dest, err := stagingDirectories(rootDir, path, destDir, maxSize)
	if err != nil {
		return nil, err
	}
	rel, err := relativePath(root, filepath.ToSlash(path))
	if err != nil {
		return nil, err
	}
	if !filepath.IsLocal(rel) {
		return nil, errors.New("file must have a local path beneath the upload root")
	}
	source := filepath.Join(root, rel)
	parents, err := holdWindowsDirectories(filepath.Dir(source), false)
	if err != nil {
		return nil, err
	}
	defer closeWindowsHandles(parents)

	handle, info, err := openWindowsStagePath(source, syscall.GENERIC_READ, false)
	if err != nil {
		return nil, err
	}
	src := os.NewFile(uintptr(handle), source)
	defer src.Close()
	if info.NumberOfLinks != 1 {
		return nil, errors.New("upload source must have exactly one hard link")
	}
	if uint64(info.FileSizeHigh)<<32|uint64(info.FileSizeLow) > uint64(maxSize) {
		return nil, fmt.Errorf("upload exceeds %d bytes", maxSize)
	}
	canonicalRoot, err := filepath.EvalSymlinks(extendedWindowsPath(root))
	if err != nil {
		return nil, err
	}
	canonicalSource, err := filepath.EvalSymlinks(extendedWindowsPath(source))
	if err != nil {
		return nil, err
	}
	canonicalRel, err := filepath.Rel(canonicalRoot, canonicalSource)
	if err != nil || canonicalRel == "." || !filepath.IsLocal(canonicalRel) {
		return nil, errors.New("canonical file path must be beneath the upload root")
	}

	destination, err := holdWindowsDirectories(dest, true)
	if err != nil {
		return nil, err
	}
	defer closeWindowsHandles(destination)
	return copyStagedFile(src, dest, safeName(canonicalRel), maxSize, 0)
}

func extendedWindowsPath(path string) string {
	if strings.HasPrefix(path, `\\`) {
		return `\\?\UNC\` + path[2:]
	}
	return `\\?\` + path
}

func holdWindowsDirectories(path string, create bool) ([]syscall.Handle, error) {
	var components []string
	for {
		components = append(components, path)
		parent := filepath.Dir(path)
		if parent == path {
			break
		}
		path = parent
	}

	// Hold the checked directories without delete sharing so that a checked
	// component cannot be renamed or removed before opening the next one.
	var handles []syscall.Handle
	// Attribute-only opens do not enforce sharing restrictions.
	const directoryAccess = syscall.FILE_LIST_DIRECTORY | 0x80 // FILE_READ_ATTRIBUTES
	for i := len(components) - 1; i >= 0; i-- {
		path := components[i]
		handle, _, err := openWindowsStagePath(path, directoryAccess, true)
		if create && i < len(components)-1 && errors.Is(err, os.ErrNotExist) {
			mkdirErr := os.Mkdir(path, 0700)
			if mkdirErr == nil || errors.Is(mkdirErr, os.ErrExist) {
				handle, _, err = openWindowsStagePath(path, directoryAccess, true)
			} else {
				err = mkdirErr
			}
		}
		if err != nil {
			closeWindowsHandles(handles)
			return nil, err
		}
		handles = append(handles, handle)
	}
	return handles, nil
}

func closeWindowsHandles(handles []syscall.Handle) {
	for i := len(handles) - 1; i >= 0; i-- {
		syscall.CloseHandle(handles[i])
	}
}

func openWindowsStagePath(path string, access uint32, directory bool) (syscall.Handle, syscall.ByHandleFileInformation, error) {
	var info syscall.ByHandleFileInformation
	if !filepath.IsAbs(path) || strings.HasPrefix(path, `\\?\`) || strings.HasPrefix(path, `\\.\`) {
		return 0, info, fmt.Errorf("invalid Windows staging path: %s", path)
	}
	name, err := syscall.UTF16PtrFromString(extendedWindowsPath(path))
	if err != nil {
		return 0, info, err
	}
	handle, err := syscall.CreateFile(name, access, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE, nil, syscall.OPEN_EXISTING,
		syscall.FILE_FLAG_OPEN_REPARSE_POINT|syscall.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return 0, info, &os.PathError{Op: "open for staging", Path: path, Err: err}
	}
	err = syscall.GetFileInformationByHandle(handle, &info)
	if err == nil {
		var fileType uint32
		fileType, err = syscall.GetFileType(handle)
		if err == nil && (fileType != syscall.FILE_TYPE_DISK ||
			info.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
			(info.FileAttributes&syscall.FILE_ATTRIBUTE_DIRECTORY != 0) != directory) {
			err = errors.New("unexpected file type or reparse point")
		}
	}
	if err != nil {
		syscall.CloseHandle(handle)
		return 0, info, &os.PathError{Op: "verify staging path", Path: path, Err: err}
	}
	return handle, info, nil
}
