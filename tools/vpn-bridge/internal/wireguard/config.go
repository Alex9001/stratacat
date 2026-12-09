package wireguard

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
)

const (
	maxInputSize = 256 * 1024
	maxLineSize  = 8192
)

// Config is a validated single-peer wg-quick style WireGuard configuration.
// PrivateKey and PresharedKey are intentionally never included in error text.
type Config struct {
	Interface InterfaceConfig
	Peer      PeerConfig
}

type InterfaceConfig struct {
	PrivateKey string
	Addresses  []netip.Prefix
	DNS        []netip.Addr
	MTU        int
	HasMTU     bool
}

type PeerConfig struct {
	PublicKey           string
	PresharedKey        string
	HasPresharedKey     bool
	Endpoint            string
	AllowedIPs          []netip.Prefix
	PersistentKeepalive int
	HasKeepalive        bool
}

// Parse validates a strict subset of wg-quick configuration syntax. Unknown
// sections and keys are rejected.
func Parse(data []byte) (*Config, error) {
	if len(data) == 0 {
		return nil, errors.New("wireguard config is empty")
	}
	if len(data) > maxInputSize {
		return nil, errors.New("wireguard config exceeds maximum size")
	}
	data = bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})

	var cfg Config
	section := ""
	seenSection := map[string]bool{}
	seenKeys := map[string]bool{}
	lineNo := 0

	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 1024), maxLineSize)
	for scanner.Scan() {
		lineNo++
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		if strings.HasPrefix(line, "[") || strings.HasSuffix(line, "]") {
			if len(line) < 3 || !strings.HasPrefix(line, "[") || !strings.HasSuffix(line, "]") {
				return nil, fmt.Errorf("line %d: malformed section header", lineNo)
			}
			name := strings.TrimSpace(line[1 : len(line)-1])
			if name != "Interface" && name != "Peer" {
				return nil, fmt.Errorf("line %d: unsupported section", lineNo)
			}
			if seenSection[name] {
				return nil, fmt.Errorf("line %d: duplicate %s section", lineNo, name)
			}
			seenSection[name] = true
			section = name
			continue
		}
		if section == "" {
			return nil, fmt.Errorf("line %d: directive outside a section", lineNo)
		}
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			return nil, fmt.Errorf("line %d: expected key = value", lineNo)
		}
		key = strings.TrimSpace(key)
		value = strings.TrimSpace(stripInlineComment(value))
		if key == "" || value == "" {
			return nil, fmt.Errorf("line %d: empty key or value", lineNo)
		}
		if !validDirectiveName(key) {
			return nil, fmt.Errorf("line %d: invalid directive name", lineNo)
		}
		seenID := section + "." + key
		if seenKeys[seenID] {
			return nil, fmt.Errorf("line %d: duplicate directive %s", lineNo, key)
		}
		seenKeys[seenID] = true

		var err error
		switch section + "." + key {
		case "Interface.PrivateKey":
			err = validateKey(value)
			cfg.Interface.PrivateKey = value
		case "Interface.Address":
			cfg.Interface.Addresses, err = parsePrefixList(value)
		case "Interface.DNS":
			cfg.Interface.DNS, err = parseAddrList(value)
		case "Interface.MTU":
			cfg.Interface.MTU, err = parseMTU(value)
			cfg.Interface.HasMTU = err == nil
		case "Peer.PublicKey":
			err = validateKey(value)
			cfg.Peer.PublicKey = value
		case "Peer.Endpoint":
			err = validateEndpoint(value)
			cfg.Peer.Endpoint = value
		case "Peer.AllowedIPs":
			cfg.Peer.AllowedIPs, err = parsePrefixList(value)
		case "Peer.PresharedKey":
			err = validateKey(value)
			cfg.Peer.PresharedKey = value
			cfg.Peer.HasPresharedKey = err == nil
		case "Peer.PersistentKeepalive":
			cfg.Peer.PersistentKeepalive, err = parseKeepalive(value)
			cfg.Peer.HasKeepalive = err == nil
		default:
			err = errors.New("unsupported directive")
		}
		if err != nil {
			return nil, fmt.Errorf("line %d: %w", lineNo, err)
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, errors.New("failed reading wireguard config")
	}
	if !seenSection["Interface"] || !seenSection["Peer"] {
		return nil, errors.New("wireguard config requires exactly one [Interface] and one [Peer] section")
	}
	if cfg.Interface.PrivateKey == "" {
		return nil, errors.New("wireguard interface private key is missing")
	}
	if len(cfg.Interface.Addresses) == 0 {
		return nil, errors.New("wireguard interface address is missing")
	}
	if cfg.Peer.PublicKey == "" {
		return nil, errors.New("wireguard peer public key is missing")
	}
	if cfg.Peer.Endpoint == "" {
		return nil, errors.New("wireguard peer endpoint is missing")
	}
	if len(cfg.Peer.AllowedIPs) == 0 {
		return nil, errors.New("wireguard peer allowed IPs are missing")
	}
	routes := make(map[string]bool)
	for _, p := range cfg.Peer.AllowedIPs {
		routes[p.Masked().String()] = true
	}
	if cfg.HasIPv4() && !(routes["0.0.0.0/0"] || routes["0.0.0.0/1"] && routes["128.0.0.0/1"]) ||
		cfg.HasIPv6() && !(routes["::/0"] || routes["::/1"] && routes["8000::/1"]) {
		return nil, ErrSplitTunnel
	}
	if cfg.Peer.PersistentKeepalive == 0 || cfg.Peer.PersistentKeepalive > 25 {
		cfg.Peer.PersistentKeepalive = 25
		cfg.Peer.HasKeepalive = true
	}
	if len(cfg.Interface.DNS) == 0 {
		dns := "1.1.1.1"
		if !cfg.HasIPv4() {
			dns = "2606:4700:4700::1111"
		}
		cfg.Interface.DNS = []netip.Addr{netip.MustParseAddr(dns)}
	}
	ipv4, ipv6 := cfg.HasIPv4(), cfg.HasIPv6()
	for _, dns := range cfg.Interface.DNS {
		if dns.Is4() && ipv4 || dns.Is6() && ipv6 {
			return &cfg, nil
		}
	}
	return nil, errors.New("wireguard DNS requires a server in an enabled interface address family")
}

func stripInlineComment(value string) string {
	for i, r := range value {
		if (r == '#' || r == ';') && (i == 0 || value[i-1] == ' ' || value[i-1] == '\t') {
			return strings.TrimSpace(value[:i])
		}
	}
	return value
}

func validDirectiveName(s string) bool {
	if s == "" || len(s) > 64 {
		return false
	}
	for _, r := range s {
		if (r < 'A' || r > 'Z') && (r < 'a' || r > 'z') && (r < '0' || r > '9') && r != '-' && r != '_' {
			return false
		}
	}
	return true
}

func validateKey(s string) error {
	if len(s) != 44 {
		return errors.New("wireguard key has invalid length")
	}
	decoded, err := base64.StdEncoding.DecodeString(s)
	if err != nil || len(decoded) != 32 || base64.StdEncoding.EncodeToString(decoded) != s {
		return errors.New("wireguard key is not canonical 32-byte base64")
	}
	allZero := true
	for _, b := range decoded {
		if b != 0 {
			allZero = false
			break
		}
	}
	if allZero {
		return errors.New("wireguard key is cryptographically weak")
	}
	return nil
}

func parseMTU(s string) (int, error) {
	mtu, err := strconv.Atoi(s)
	if err != nil || mtu < 576 || mtu > 65535 {
		return 0, errors.New("wireguard MTU must be an integer between 576 and 65535")
	}
	return mtu, nil
}

func parseKeepalive(s string) (int, error) {
	keepalive, err := strconv.Atoi(s)
	if err != nil || keepalive < 0 || keepalive > 65535 {
		return 0, errors.New("persistent keepalive must be an integer between 0 and 65535")
	}
	return keepalive, nil
}

func parsePrefixList(s string) ([]netip.Prefix, error) {
	parts := strings.Split(s, ",")
	out := make([]netip.Prefix, 0, len(parts))
	for _, part := range parts {
		part = strings.TrimSpace(part)
		prefix, err := netip.ParsePrefix(part)
		if err != nil {
			return nil, errors.New("invalid IP prefix")
		}
		out = append(out, prefix)
	}
	if len(out) == 0 {
		return nil, errors.New("empty IP prefix list")
	}
	return out, nil
}

func parseAddrList(s string) ([]netip.Addr, error) {
	parts := strings.Split(s, ",")
	out := make([]netip.Addr, 0, len(parts))
	for _, part := range parts {
		part = strings.TrimSpace(part)
		addr, err := netip.ParseAddr(part)
		if err != nil || !addr.IsValid() || addr.Zone() != "" || !addr.Unmap().IsGlobalUnicast() || netip.MustParsePrefix("0.0.0.0/8").Contains(addr.Unmap()) {
			return nil, errors.New("invalid DNS server IP address")
		}
		out = append(out, addr.Unmap())
	}
	if len(out) == 0 {
		return nil, errors.New("empty DNS server list")
	}
	return out, nil
}

func validateEndpoint(endpoint string) error {
	host, portText, err := net.SplitHostPort(endpoint)
	if err != nil {
		return errors.New("wireguard endpoint must be host:port")
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port < 1 || port > 65535 {
		return errors.New("wireguard endpoint port must be between 1 and 65535")
	}
	if strings.TrimSpace(host) != host || host == "" || len(host) > 253 || strings.ContainsAny(host, " \t\r\n\x00/\\") {
		return errors.New("wireguard endpoint host is invalid")
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.IsUnspecified() || ip.Zone() != "" {
			return errors.New("wireguard endpoint host is invalid")
		}
		return nil
	}
	labels := strings.Split(strings.TrimSuffix(host, "."), ".")
	for _, label := range labels {
		if label == "" || len(label) > 63 || strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") {
			return errors.New("wireguard endpoint host is invalid")
		}
		for _, r := range label {
			if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != '-' {
				return errors.New("wireguard endpoint host is invalid")
			}
		}
	}
	return nil
}

var ErrSplitTunnel = errors.New("split tunneling is unsupported: AllowedIPs must cover each interface address family")

func (c *Config) HasIPv4() bool {
	for _, p := range c.Interface.Addresses {
		if p.Addr().Is4() {
			return true
		}
	}
	return false
}

func (c *Config) HasIPv6() bool {
	for _, p := range c.Interface.Addresses {
		if p.Addr().Is6() {
			return true
		}
	}
	return false
}

// FormatUAPI formats a validated single-peer profile for an in-memory IpcSet.
func (c *Config) FormatUAPI() string {
	key := func(base64Key string) string {
		raw, _ := base64.StdEncoding.DecodeString(base64Key)
		return hex.EncodeToString(raw)
	}
	var out strings.Builder
	fmt.Fprintf(&out, "private_key=%s\nreplace_peers=true\npublic_key=%s\n", key(c.Interface.PrivateKey), key(c.Peer.PublicKey))
	if c.Peer.HasPresharedKey {
		fmt.Fprintf(&out, "preshared_key=%s\n", key(c.Peer.PresharedKey))
	}
	fmt.Fprintf(&out, "endpoint=%s\npersistent_keepalive_interval=%d\n", c.Peer.Endpoint, c.Peer.PersistentKeepalive)
	for _, p := range c.Peer.AllowedIPs {
		fmt.Fprintf(&out, "allowed_ip=%s\n", p.Masked())
	}
	return out.String()
}
