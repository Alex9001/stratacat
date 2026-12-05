//go:build !linux || (!amd64 && !arm64)

package fsbroker

import "errors"

func StageFileWithLimit(rootDir, path, destDir string, maxSize int64) (*StagedAsset, error) {
	return nil, errors.New("file staging requires Linux amd64 or arm64 with openat2")
}
