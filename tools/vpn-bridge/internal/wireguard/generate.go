package wireguard

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
)

// Generated contains a wireproxy configuration and the loopback endpoint it
// uses internally. The supervisor advertises a separate, bridge-owned listener. Credentials are random for every generation call.
type Generated struct {
	Contents    []byte
	BindAddress string
	Port        int
	Username    string
	Password    string
	DNS         []netip.Addr
}

type GenerateOptions struct {
	// DefaultDNS is used when the source WireGuard configuration has no DNS
	// directive. If nil, 1.1.1.1 is used so domain resolution is kept inside
	// the tunnel rather than silently falling back to the host resolver.
	DefaultDNS []netip.Addr
	Random     io.Reader
	// AllocatePort defaults to asking the OS for an available loopback port.
	AllocatePort func() (int, error)
}

func Generate(cfg *Config, opts GenerateOptions) (*Generated, error) {
	if cfg == nil {
		return nil, errors.New("wireguard config is nil")
	}
	if err := validateSemanticConfig(cfg); err != nil {
		return nil, err
	}
	random := opts.Random
	if random == nil {
		random = rand.Reader
	}
	username, err := randomToken(random, 18)
	if err != nil {
		return nil, errors.New("failed generating SOCKS username")
	}
	password, err := randomToken(random, 24)
	if err != nil {
		return nil, errors.New("failed generating SOCKS password")
	}
	allocatePort := opts.AllocatePort
	if allocatePort == nil {
		allocatePort = loopbackPort
	}
	port, err := allocatePort()
	if err != nil || port < 1 || port > 65535 {
		return nil, errors.New("failed allocating loopback SOCKS port")
	}
	dnsServers := cfg.Interface.DNS
	if len(dnsServers) == 0 {
		dnsServers = opts.DefaultDNS
		if len(dnsServers) == 0 {
			dnsServers = []netip.Addr{netip.MustParseAddr("1.1.1.1")}
		}
	}
	for _, dns := range dnsServers {
		if !dns.IsValid() || dns.Zone() != "" {
			return nil, errors.New("wireguard DNS server is invalid")
		}
	}

	var b strings.Builder
	b.WriteString("[Interface]\n")
	b.WriteString("PrivateKey = " + cfg.Interface.PrivateKey + "\n")
	b.WriteString("Address = " + joinPrefixes(cfg.Interface.Addresses) + "\n")
	b.WriteString("DNS = " + joinAddrs(dnsServers) + "\n")
	if cfg.Interface.HasMTU {
		fmt.Fprintf(&b, "MTU = %d\n", cfg.Interface.MTU)
	}
	b.WriteString("\n[Peer]\n")
	b.WriteString("PublicKey = " + cfg.Peer.PublicKey + "\n")
	if cfg.Peer.HasPresharedKey {
		b.WriteString("PresharedKey = " + cfg.Peer.PresharedKey + "\n")
	}
	b.WriteString("Endpoint = " + cfg.Peer.Endpoint + "\n")
	b.WriteString("AllowedIPs = " + joinPrefixes(cfg.Peer.AllowedIPs) + "\n")
	if cfg.Peer.HasKeepalive {
		fmt.Fprintf(&b, "PersistentKeepalive = %d\n", cfg.Peer.PersistentKeepalive)
	}
	fmt.Fprintf(&b, "\n[Socks5]\nBindAddress = 127.0.0.1:%d\nUsername = %s\nPassword = %s\n", port, username, password)

	return &Generated{
		Contents:    []byte(b.String()),
		BindAddress: fmt.Sprintf("127.0.0.1:%d", port),
		Port:        port,
		Username:    username,
		Password:    password,
		DNS:         append([]netip.Addr(nil), dnsServers...),
	}, nil
}

func loopbackPort() (int, error) {
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		return 0, err
	}
	port := listener.Addr().(*net.TCPAddr).Port
	return port, listener.Close()
}

// WriteFile atomically installs a generated configuration with mode 0600.
func WriteFile(path string, generated *Generated) error {
	if generated == nil || len(generated.Contents) == 0 {
		return errors.New("generated wireproxy config is empty")
	}
	if path == "" {
		return errors.New("output path is empty")
	}
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".wireproxy-*.tmp")
	if err != nil {
		return fmt.Errorf("create temporary config: %w", err)
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return fmt.Errorf("secure temporary config permissions: %w", err)
	}
	if _, err := tmp.Write(generated.Contents); err != nil {
		tmp.Close()
		return fmt.Errorf("write temporary config: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return fmt.Errorf("sync temporary config: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temporary config: %w", err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("install generated config: %w", err)
	}
	return nil
}

func randomToken(random io.Reader, byteLen int) (string, error) {
	buf := make([]byte, byteLen)
	if _, err := io.ReadFull(random, buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func validateSemanticConfig(cfg *Config) error {
	if validateKey(cfg.Interface.PrivateKey) != nil {
		return errors.New("wireguard interface private key is invalid")
	}
	if validateKey(cfg.Peer.PublicKey) != nil || len(cfg.Interface.Addresses) == 0 || len(cfg.Peer.AllowedIPs) == 0 {
		return errors.New("wireguard config is incomplete or invalid")
	}
	for _, prefix := range cfg.Interface.Addresses {
		if !prefix.IsValid() {
			return errors.New("wireguard interface address is invalid")
		}
	}
	for _, prefix := range cfg.Peer.AllowedIPs {
		if !prefix.IsValid() {
			return errors.New("wireguard peer allowed IP is invalid")
		}
	}
	for _, dns := range cfg.Interface.DNS {
		if !dns.IsValid() {
			return errors.New("wireguard DNS server is invalid")
		}
	}
	if cfg.Interface.HasMTU && (cfg.Interface.MTU < 576 || cfg.Interface.MTU > 65535) {
		return errors.New("wireguard MTU is invalid")
	}
	if cfg.Peer.HasPresharedKey && validateKey(cfg.Peer.PresharedKey) != nil {
		return errors.New("wireguard preshared key is invalid")
	}
	if cfg.Peer.HasKeepalive && (cfg.Peer.PersistentKeepalive < 0 || cfg.Peer.PersistentKeepalive > 65535) {
		return errors.New("wireguard persistent keepalive is invalid")
	}
	return validateEndpoint(cfg.Peer.Endpoint)
}

func joinPrefixes(prefixes []netip.Prefix) string {
	parts := make([]string, len(prefixes))
	for i, prefix := range prefixes {
		parts[i] = prefix.String()
	}
	return strings.Join(parts, ", ")
}

func joinAddrs(addrs []netip.Addr) string {
	parts := make([]string, len(addrs))
	for i, addr := range addrs {
		parts[i] = addr.String()
	}
	return strings.Join(parts, ", ")
}
