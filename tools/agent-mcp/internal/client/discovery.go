package client

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type Discovery struct {
	Version     int             `json:"version"`
	PID         int             `json:"pid"`
	ProfileHash string          `json:"profile_hash"`
	ProfileName string          `json:"profile_name"`
	SocketPath  string          `json:"socket_path"`
	AuthToken   string          `json:"-"`
	StartedAt   json.RawMessage `json:"started_at"`
}

type Target struct {
	Socket  string
	Profile string
}

// Resolve selects one profile or uses an explicit socket. The discovery
// sidecar beside an explicit socket supplies its bootstrap token if present.
func (target Target) Resolve() (Discovery, error) {
	socket := target.Socket
	if socket == "" && target.Profile == "" {
		socket = AgentSocketEnv()
	}
	if socket != "" {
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
			}
		}
		if err := probe(d); err != nil {
			return Discovery{}, err
		}
		return d, nil
	}

	var matches []Discovery
	for _, d := range Discover() {
		if target.Profile == "" || target.Profile == d.ProfileName || target.Profile == d.ProfileHash {
			matches = append(matches, d)
		}
	}
	switch len(matches) {
	case 0:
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
	dirs := []string{filepath.Join("/tmp", "bb-"+strconv.Itoa(os.Getuid()))}
	if runtime := os.Getenv("XDG_RUNTIME_DIR"); filepath.IsAbs(runtime) {
		dirs = append([]string{filepath.Join(runtime, "bb")}, dirs...)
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
			if err == nil && !seen[d.SocketPath] && probe(d) == nil {
				found = append(found, d)
				seen[d.SocketPath] = true
			}
		}
	}
	return found
}

func probe(d Discovery) error {
	conn, err := net.DialTimeout("unix", d.SocketPath, 250*time.Millisecond)
	if err != nil {
		return err
	}
	defer conn.Close()
	return verifyPeer(conn.(*net.UnixConn), d.PID)
}

func readDiscovery(path string) (Discovery, error) {
	var wire struct {
		Discovery
		Token string `json:"auth_token"`
	}
	if err := verifyPrivateDir(filepath.Dir(path)); err != nil {
		return Discovery{}, err
	}
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_CLOEXEC|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return Discovery{}, fmt.Errorf("open discovery %s: %w", path, err)
	}
	f := os.NewFile(uintptr(fd), path)
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return Discovery{}, err
	}
	const maxDiscovery = 64 << 10
	if !info.Mode().IsRegular() || !ownedWithMode(info, 0600) || info.Size() > maxDiscovery {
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
	expectedSocket := strings.TrimSuffix(path, ".json") + ".sock"
	if d.Version != 1 || d.PID <= 0 || d.SocketPath != expectedSocket || d.AuthToken == "" {
		return Discovery{}, fmt.Errorf("invalid discovery record: %s", path)
	}
	if err := syscall.Kill(d.PID, 0); err != nil {
		return Discovery{}, fmt.Errorf("discovery PID %d is unavailable: %w", d.PID, err)
	}
	return d, verifySocket(d.SocketPath)
}

func verifyPrivateDir(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() || !ownedWithMode(info, 0700) {
		return fmt.Errorf("discovery directory must be owned by this user with mode 0700: %s", path)
	}
	return nil
}

func verifySocket(path string) error {
	if len(path) > 103 {
		return fmt.Errorf("agent socket path exceeds 103 bytes: %s", path)
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSocket == 0 || !ownedWithMode(info, 0600) {
		return fmt.Errorf("agent socket must be owned by this user with mode 0600: %s", path)
	}
	return nil
}

func ownedWithMode(info os.FileInfo, mode os.FileMode) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && stat.Uid == uint32(os.Getuid()) &&
		info.Mode()&(os.ModePerm|os.ModeSetuid|os.ModeSetgid|os.ModeSticky) == mode
}
