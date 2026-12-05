package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"syscall"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
)

type cachedSession struct {
	browser.SessionHandle
	Socket string `json:"socket_path"`
}

const cacheFilename = "session.json"

func (o *options) useCachedSession() error {
	dir, err := sessionDirectory()
	if err != nil {
		return nil // The CLI can use explicit handles when no cache directory exists.
	}
	cached, err := readSession(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read CLI session cache: %w", err)
	}
	if o.session.ID != "" && o.session.ID != cached.ID {
		return nil
	}
	if o.target != (client.Target{}) || os.Getenv("BRANDBROWSER_AGENT_SOCK") != "" {
		target, err := o.target.Resolve()
		if err != nil {
			return err
		}
		if target.SocketPath != cached.Socket {
			return nil
		}
	}
	o.target = client.Target{Socket: cached.Socket}
	o.session.ID = cached.ID
	if o.session.Token == "" {
		o.session.Token = cached.Token
	}
	return nil
}

func sessionDirectory() (string, error) {
	base, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "brandbrowser-agent"), nil
}

// The lock covers both replacement and the compare-and-remove on session stop.
func updateSession(create bool, update func(string) error) error {
	dir, err := sessionDirectory()
	if err != nil {
		return err
	}
	if create {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return err
		}
	}
	f, err := openCacheDir(dir)
	if errors.Is(err, os.ErrNotExist) && !create {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()
	for {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX)
		if err != syscall.EINTR {
			break
		}
	}
	if err != nil {
		return err
	}
	return update(dir)
}

func openCacheDir(dir string) (*os.File, error) {
	fd, err := syscall.Open(dir, syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_RDONLY, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), dir)
	if err := checkMode(f, 0700, syscall.S_IFDIR); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func readSession(dir string) (cachedSession, error) {
	var cached cachedSession
	parent, err := openCacheDir(dir)
	if err != nil {
		return cached, err
	}
	defer parent.Close()

	fd, err := syscall.Openat(int(parent.Fd()), cacheFilename, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0)
	if err != nil {
		return cached, err
	}
	f := os.NewFile(uintptr(fd), cacheFilename)
	defer f.Close()
	if err := checkMode(f, 0600, syscall.S_IFREG); err != nil {
		return cached, err
	}
	const maxSize = 64 << 10
	data, err := io.ReadAll(io.LimitReader(f, maxSize+1))
	if err != nil {
		return cached, err
	}
	if len(data) > maxSize || json.Unmarshal(data, &cached) != nil ||
		cached.ID == "" || cached.Token == "" || !filepath.IsAbs(cached.Socket) {
		return cachedSession{}, errors.New("invalid cached session handle")
	}
	return cached, nil
}

func checkMode(f *os.File, mode, kind uint32) error {
	var stat syscall.Stat_t
	if err := syscall.Fstat(int(f.Fd()), &stat); err != nil {
		return err
	}
	if stat.Uid != uint32(os.Getuid()) || uint32(stat.Mode)&(syscall.S_IFMT|07777) != kind|mode {
		return fmt.Errorf("%s must be owned by this user with mode %04o", f.Name(), mode)
	}
	return nil
}

func saveSession(cached cachedSession) error {
	return updateSession(true, func(dir string) error {
		f, err := os.CreateTemp(dir, ".session-*")
		if err != nil {
			return err
		}
		defer os.Remove(f.Name())
		encodeErr := json.NewEncoder(f).Encode(cached)
		if err := errors.Join(encodeErr, f.Close()); err != nil {
			return err
		}
		return os.Rename(f.Name(), filepath.Join(dir, cacheFilename))
	})
}

func clearSession(id, socket string) error {
	return updateSession(false, func(dir string) error {
		cached, err := readSession(dir)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if cached.ID != id || cached.Socket != socket {
			return nil
		}
		return os.Remove(filepath.Join(dir, cacheFilename))
	})
}
