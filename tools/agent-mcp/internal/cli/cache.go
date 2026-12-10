package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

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
	if o.target != (client.Target{}) || client.AgentSocketEnv() != "" {
		target, err := o.target.Resolve()
		if err != nil {
			return err
		}
		if target.Address() != cached.Socket {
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
	return filepath.Join(base, "stratacat-agent"), nil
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
	lock, err := lockCacheDir(dir)
	if errors.Is(err, os.ErrNotExist) && !create {
		return nil
	}
	if err != nil {
		return err
	}
	defer lock.Close()
	return update(dir)
}

func readSession(dir string) (cachedSession, error) {
	var cached cachedSession
	parent, err := openCacheDir(dir)
	if err != nil {
		return cached, err
	}
	defer parent.Close()

	f, err := openCacheFile(parent)
	if err != nil {
		return cached, err
	}
	defer f.Close()
	const maxSize = 64 << 10
	data, err := io.ReadAll(io.LimitReader(f, maxSize+1))
	if err != nil {
		return cached, err
	}
	if len(data) > maxSize || json.Unmarshal(data, &cached) != nil ||
		cached.ID == "" || cached.Token == "" ||
		(!filepath.IsAbs(cached.Socket) && !client.IsLoopbackEndpoint(cached.Socket)) {
		return cachedSession{}, errors.New("invalid cached session handle")
	}
	return cached, nil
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
