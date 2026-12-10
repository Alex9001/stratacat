package client

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

type Discovery struct {
	Version     int             `json:"version"`
	Transport   string          `json:"transport,omitempty"`
	Endpoint    string          `json:"endpoint,omitempty"`
	PID         int             `json:"pid"`
	ProfileHash string          `json:"profile_hash"`
	ProfileName string          `json:"profile_name"`
	ProfileDir  string          `json:"profile_dir,omitempty"`
	SocketPath  string          `json:"socket_path"`
	AuthToken   string          `json:"-"`
	StartedAt   json.RawMessage `json:"started_at"`
}

func (d Discovery) Address() string {
	if d.Transport == "tcp" {
		return d.Endpoint
	}
	return d.SocketPath
}

// IsLoopbackEndpoint accepts only a numeric IPv4 loopback address and port.
func IsLoopbackEndpoint(endpoint string) bool {
	port, ok := strings.CutPrefix(endpoint, "127.0.0.1:")
	if !ok || len(port) == 0 || len(port) > 5 {
		return false
	}
	n, err := strconv.ParseUint(port, 10, 16)
	return err == nil && n != 0 && strconv.FormatUint(n, 10) == port
}

type Target struct {
	Socket  string
	Profile string
}

// Resolve selects a profile, an explicit Unix socket, or a discovered TCP
// endpoint. A Unix socket's sidecar supplies its bootstrap token if present.
func (target Target) Resolve() (Discovery, error) {
	socket := target.Socket
	if socket == "" && target.Profile == "" {
		socket = AgentSocketEnv()
	}
	if socket != "" && (runtime.GOOS != "windows" || !IsLoopbackEndpoint(socket)) {
		path, err := filepath.Abs(socket)
		if err != nil {
			return Discovery{}, err
		}
		if err := verifySocket(path); err != nil {
			return Discovery{}, err
		}
		d := Discovery{SocketPath: path}
		if strings.HasSuffix(path, ".sock") {
			sidecar := strings.TrimSuffix(path, ".sock") + ".json"
			if _, err := os.Lstat(sidecar); !errors.Is(err, os.ErrNotExist) {
				d, err = readDiscovery(sidecar)
				if err != nil {
					return Discovery{}, err
				}
				if d.SocketPath != path {
					return Discovery{}, errors.New("discovery sidecar does not describe the specified Unix socket")
				}
			}
		}
		if err := probe(d); err != nil {
			return Discovery{}, err
		}
		return d, nil
	}

	var matches []Discovery
	for _, d := range Discover() {
		if socket != "" && (d.Transport != "tcp" || d.Endpoint != socket) {
			continue
		}
		if target.Profile == "" || target.Profile == d.ProfileName || target.Profile == d.ProfileHash {
			matches = append(matches, d)
		}
	}
	switch len(matches) {
	case 0:
		if socket != "" {
			return Discovery{}, fmt.Errorf("no live Stratacat agent at %s", socket)
		}
		if target.Profile != "" {
			return Discovery{}, fmt.Errorf("no live Stratacat agent for profile %q", target.Profile)
		}
		return Discovery{}, errors.New("no live Stratacat agent sockets found")
	case 1:
		return matches[0], nil
	default:
		return Discovery{}, errors.New("multiple live Stratacat agent sockets match; use --profile or --socket")
	}
}

// AgentSocketEnv returns STRATACAT_AGENT_SOCK, or BRANDBROWSER_AGENT_SOCK when
// the Stratacat variable is unset or empty.
func AgentSocketEnv() string {
	if value := os.Getenv("STRATACAT_AGENT_SOCK"); value != "" {
		return value
	}
	return os.Getenv("BRANDBROWSER_AGENT_SOCK")
}

// Discover ignores stale and untrusted records and returns each socket once.
func Discover() []Discovery {
	var dirs []string
	if dir := os.Getenv("XDG_RUNTIME_DIR"); runtime.GOOS != "windows" && filepath.IsAbs(dir) {
		dirs = append(dirs, filepath.Join(dir, "bb"))
	}
	if dir := defaultDiscoveryDir(); dir != "" {
		dirs = append(dirs, dir)
	}
	found := make([]Discovery, 0)
	seen := make(map[string]bool)
	for _, dir := range dirs {
		if verifyPrivateDir(dir) != nil {
			continue
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			d, err := readDiscovery(filepath.Join(dir, entry.Name()))
			// A production TCP record is published only on Windows. Unix
			// discovery continues to require a local socket and peer checks.
			if err != nil || (d.Transport == "tcp" && runtime.GOOS != "windows") {
				continue
			}
			address := d.Address()
			if !seen[address] && probe(d) == nil {
				found = append(found, d)
				seen[address] = true
			}
		}
	}
	return found
}

func probe(d Discovery) error {
	ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
	defer cancel()
	conn, err := d.dial(ctx)
	if err != nil {
		return err
	}
	conn.Close()
	return nil
}

func readDiscovery(path string) (Discovery, error) {
	var wire struct {
		Discovery
		Token string `json:"auth_token"`
	}
	if err := verifyPrivateDir(filepath.Dir(path)); err != nil {
		return Discovery{}, err
	}
	f, err := openDiscovery(path)
	if err != nil {
		return Discovery{}, fmt.Errorf("open discovery %s: %w", path, err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return Discovery{}, err
	}
	const maxDiscovery = 64 << 10
	if !validDiscoveryFile(info) || info.Size() > maxDiscovery {
		return Discovery{}, fmt.Errorf("invalid discovery permissions or size: %s", path)
	}
	data, err := io.ReadAll(io.LimitReader(f, maxDiscovery+1))
	if err != nil {
		return Discovery{}, err
	}
	if len(data) > maxDiscovery || json.Unmarshal(data, &wire) != nil {
		return Discovery{}, fmt.Errorf("invalid discovery JSON: %s", path)
	}
	d := wire.Discovery
	d.AuthToken = wire.Token
	if d.Version != 1 || d.PID <= 0 || d.AuthToken == "" {
		return Discovery{}, fmt.Errorf("invalid discovery record: %s", path)
	}
	switch d.Transport {
	case "", "unix":
		if d.SocketPath != strings.TrimSuffix(path, ".json")+".sock" || d.Endpoint != "" {
			return Discovery{}, fmt.Errorf("invalid Unix socket in discovery record: %s", path)
		}
		if err := verifySocket(d.SocketPath); err != nil {
			return Discovery{}, err
		}
	case "tcp":
		if d.SocketPath != "" || !IsLoopbackEndpoint(d.Endpoint) {
			return Discovery{}, fmt.Errorf("invalid IPv4 loopback endpoint in discovery record: %s", path)
		}
	default:
		return Discovery{}, fmt.Errorf("unknown agent transport in discovery record: %s", path)
	}
	if err := checkDiscoveryPID(d.PID); err != nil {
		return Discovery{}, fmt.Errorf("discovery PID %d is unavailable: %w", d.PID, err)
	}
	return d, nil
}
