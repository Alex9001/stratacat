package openvpn

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode"
)

const (
	maxInputSize = 1024 * 1024
	maxLineSize  = 16384
	// OpenVPN 2.6 reads inline files through a 256-byte C buffer.
	maxOutputLine = 254
)

type Directive struct {
	Name string
	Args []string
	Line int
}

type InlineBlock struct {
	Name    string
	Content string
	Line    int
}

type configEntry struct {
	directive bool
	index     int
}

type Config struct {
	Directives   []Directive
	InlineBlocks []InlineBlock
	entries      []configEntry
}

type ValidateOptions struct {
	// AllowDangerous explicitly permits script/plugin execution directives by
	// name. It is empty and therefore fail-closed by default.
	AllowDangerous []string
	// AllowMissingTLSMaterial is intended for tests or split configuration
	// environments. Normal user-facing validation should leave it false.
	AllowMissingTLSMaterial bool
}

var dangerousDirectives = map[string]struct{}{
	"up":                    {},
	"down":                  {},
	"route-up":              {},
	"route-pre-down":        {},
	"client-connect":        {},
	"client-disconnect":     {},
	"learn-address":         {},
	"plugin":                {},
	"tls-verify":            {},
	"ipchange":              {},
	"auth-user-pass-verify": {},
	"down-pre":              {},
	"iproute":               {},
	"tls-crypt-v2-verify":   {},
	"tls-export-cert":       {},
	"auth-gen-token-secret": {},
}

// Only client options that fit the supervised process model are accepted.
// In particular, includes, daemonization, management sockets and arbitrary
// output files would escape the validation or lifecycle of a single profile.
var clientDirectives = strings.Fields(`
	client tls-client dev dev-type proto remote port rport lport local nobind
	bind resolv-retry connect-retry connect-retry-max connect-timeout
	remote-random remote-random-hostname explicit-exit-notify float
	persist-key persist-tun ping ping-restart ping-exit keepalive inactive
	auth-user-pass auth-nocache
	auth-retry key-direction
	remote-cert-tls remote-cert-ku remote-cert-eku verify-x509-name
	peer-fingerprint tls-version-min tls-version-max tls-cipher
	tls-ciphersuites tls-timeout tls-exit reneg-sec auth cipher
	data-ciphers data-ciphers-fallback allow-compression compress comp-lzo
	disable-dco tun-mtu tun-mtu-extra mssfix fragment sndbuf rcvbuf fast-io
	topology pull pull-filter route route-ipv6 route-delay route-metric
	route-nopull redirect-gateway redirect-private dhcp-option ifconfig
	ifconfig-ipv6 verb mute mute-replay-warnings
`)

var inlineBlockNames = map[string]struct{}{
	"dh": {}, "crl-verify": {}, "secret": {}, "ca": {}, "cert": {}, "key": {}, "pkcs12": {}, "extra-certs": {},
	"tls-auth": {}, "tls-crypt": {}, "tls-crypt-v2": {}, "auth-user-pass": {},
}

// Parse parses and validates an OpenVPN client profile. It is conservative:
// script execution directives are denied unless explicitly allowlisted, and
// command lines are tokenized rather than ever passed through a shell.
func Parse(data []byte) (*Config, error) {
	return ParseWithOptions(data, ValidateOptions{})
}

func ParseWithOptions(data []byte, opts ValidateOptions) (*Config, error) {
	if len(data) == 0 {
		return nil, errors.New("openvpn config is empty")
	}
	if len(data) > maxInputSize {
		return nil, errors.New("openvpn config exceeds maximum size")
	}
	if bytes.IndexByte(data, 0) >= 0 {
		return nil, errors.New("openvpn config contains a NUL byte")
	}
	data = bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})
	cfg, err := parseStructure(data)
	if err != nil {
		return nil, err
	}
	if err := validate(cfg, opts); err != nil {
		return nil, err
	}
	return cfg, nil
}

func parseStructure(data []byte) (*Config, error) {
	cfg := &Config{}
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 1024), maxLineSize)
	lineNo := 0
	for scanner.Scan() {
		lineNo++
		raw := scanner.Text()
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, ";") {
			continue
		}
		if strings.HasPrefix(trimmed, "<") && strings.HasSuffix(trimmed, ">") && !strings.Contains(trimmed, " ") {
			name := strings.TrimSuffix(strings.TrimPrefix(trimmed, "<"), ">")
			if _, ok := inlineBlockNames[name]; !ok {
				return nil, fmt.Errorf("line %d: unsupported inline block", lineNo)
			}
			startLine := lineNo
			var content strings.Builder
			closed := false
			for scanner.Scan() {
				lineNo++
				blockLine := scanner.Text()
				tag := "</" + name + ">"
				blockTrimmed := strings.TrimSpace(blockLine)
				if strings.HasPrefix(blockTrimmed, tag) {
					if blockTrimmed != tag {
						return nil, fmt.Errorf("line %d: invalid inline closing tag", lineNo)
					}
					closed = true
					break
				}
				if len(blockLine) > maxOutputLine {
					return nil, fmt.Errorf("line %d: inline data exceeds the OpenVPN line limit", lineNo)
				}
				content.WriteString(blockLine)
				content.WriteByte('\n')
				if content.Len() > maxInputSize {
					return nil, errors.New("inline block exceeds maximum size")
				}
			}
			if !closed {
				return nil, fmt.Errorf("line %d: unterminated inline block", startLine)
			}
			cfg.InlineBlocks = append(cfg.InlineBlocks, InlineBlock{Name: name, Content: content.String(), Line: startLine})
			cfg.entries = append(cfg.entries, configEntry{index: len(cfg.InlineBlocks) - 1})
			continue
		}

		fields, err := splitDirective(stripComment(raw))
		if err != nil {
			return nil, fmt.Errorf("line %d: malformed directive quoting", lineNo)
		}
		if len(fields) == 0 {
			continue
		}
		if len(fields) > 16 {
			return nil, fmt.Errorf("line %d: too many directive arguments", lineNo)
		}
		name := strings.TrimPrefix(fields[0], "--")
		if !validDirectiveName(name) {
			return nil, fmt.Errorf("line %d: invalid directive name", lineNo)
		}
		for _, arg := range fields[1:] {
			if strings.ContainsAny(arg, "\r\n") {
				return nil, fmt.Errorf("line %d: invalid newline in directive argument", lineNo)
			}
		}
		d := Directive{Name: strings.ToLower(name), Args: append([]string(nil), fields[1:]...), Line: lineNo}
		if len(formatDirective(d)) > maxOutputLine {
			return nil, fmt.Errorf("line %d: directive exceeds the OpenVPN line limit", lineNo)
		}
		cfg.Directives = append(cfg.Directives, d)
		cfg.entries = append(cfg.entries, configEntry{directive: true, index: len(cfg.Directives) - 1})
	}
	if err := scanner.Err(); err != nil {
		return nil, errors.New("failed reading openvpn config")
	}
	return cfg, nil
}

var ErrSplitTunnel = errors.New("split tunneling is unsupported")

func validate(cfg *Config, opts ValidateOptions) error {
	allowed := make(map[string]struct{}, len(opts.AllowDangerous))
	for _, name := range opts.AllowDangerous {
		allowed[strings.ToLower(strings.TrimPrefix(strings.TrimSpace(name), "--"))] = struct{}{}
	}
	var remotes, clientMode, devMode, protoMode bool
	var tlsMaterial bool
	for _, directive := range cfg.Directives {
		name := directive.Name
		if name == "auth-gen-token-secret" {
			return fmt.Errorf("line %d: external token secrets are forbidden", directive.Line)
		}
		if IsDangerousDirective(name) && name != "script-security" {
			if _, ok := allowed[name]; !ok {
				return fmt.Errorf("line %d: dangerous OpenVPN directive %q is not allowed", directive.Line, name)
			}
		} else if name == "script-security" {
			if len(directive.Args) != 1 {
				return fmt.Errorf("line %d: script-security requires one level", directive.Line)
			}
			level, err := strconv.Atoi(directive.Args[0])
			if err != nil || level < 0 || level > 3 {
				return fmt.Errorf("line %d: script-security level is invalid", directive.Line)
			}
			if _, ok := allowed[name]; !ok && level >= 2 {
				return fmt.Errorf("line %d: script-security level %d permits external scripts", directive.Line, level)
			}
		} else if !slices.Contains(clientDirectives, name) {
			return fmt.Errorf("line %d: unsupported OpenVPN directive", directive.Line)
		}

		switch name {
		case "route-nopull", "redirect-private":
			return fmt.Errorf("line %d: %w", directive.Line, ErrSplitTunnel)
		case "pull-filter":
			if len(directive.Args) != 2 {
				return fmt.Errorf("line %d: invalid pull-filter", directive.Line)
			}
			pattern := strings.ToLower(strings.TrimSpace(directive.Args[1]))
			for _, target := range []string{"redirect-gateway", "route", "route-ipv6", "dhcp-option"} {
				if strings.HasPrefix(target, pattern) || strings.HasPrefix(pattern, target) {
					return fmt.Errorf("line %d: %w", directive.Line, ErrSplitTunnel)
				}
			}
		case "client", "tls-client":
			if len(directive.Args) != 0 {
				return fmt.Errorf("line %d: client mode takes no arguments", directive.Line)
			}
			clientMode = true
		case "dev-type":
			if len(directive.Args) != 1 || (directive.Args[0] != "tun" && directive.Args[0] != "tap") {
				return fmt.Errorf("line %d: dev-type must be tun or tap", directive.Line)
			}
		case "dev":
			if len(directive.Args) != 1 || !validDevice(directive.Args[0]) {
				return fmt.Errorf("line %d: dev must name one tun or tap device", directive.Line)
			}
			devMode = true
		case "proto":
			if len(directive.Args) != 1 || !validProto(directive.Args[0]) {
				return fmt.Errorf("line %d: unsupported proto value", directive.Line)
			}
			protoMode = true
		case "remote":
			if err := validateRemote(directive); err != nil {
				return err
			}
			remotes = true
		case "dhcp-option":
			if len(directive.Args) > 0 && strings.EqualFold(directive.Args[0], "DNS") {
				if len(directive.Args) != 2 {
					return fmt.Errorf("line %d: dhcp-option DNS requires one address", directive.Line)
				}
				ip, err := netip.ParseAddr(directive.Args[1])
				if err != nil || !validTunnelIP(ip) {
					return fmt.Errorf("line %d: invalid DNS server address", directive.Line)
				}
				directive.Args[0] = "DNS"
				directive.Args[1] = ip.Unmap().String()
			}
		case "auth-user-pass":
			if len(directive.Args) != 0 {
				return fmt.Errorf("line %d: external credential files are forbidden", directive.Line)
			}
		}
	}
	for _, block := range cfg.InlineBlocks {
		if block.Name == "ca" || block.Name == "pkcs12" {
			tlsMaterial = true
		}
	}
	if !clientMode {
		return errors.New("openvpn config must enable client mode")
	}
	if !devMode {
		return errors.New("openvpn config is missing a safe dev directive")
	}
	if !protoMode && !allRemotesHaveProto(cfg.Directives) {
		return errors.New("openvpn config is missing a proto directive")
	}
	if !remotes {
		return errors.New("openvpn config requires at least one remote")
	}
	if !tlsMaterial && !opts.AllowMissingTLSMaterial {
		return errors.New("openvpn config is missing CA or PKCS#12 TLS material")
	}
	return nil
}

func validTunnelIP(ip netip.Addr) bool {
	if ip.Zone() != "" {
		return false
	}
	ip = ip.Unmap()
	return ip.IsGlobalUnicast() && !(ip.Is4() && ip.As4()[0] == 0)
}

func validateRemote(d Directive) error {
	if len(d.Args) < 2 || len(d.Args) > 3 {
		return fmt.Errorf("line %d: remote requires host and port", d.Line)
	}
	host := d.Args[0]
	if host == "" || len(host) > 253 || strings.ContainsAny(host, " \t\r\n\x00/\\") {
		return fmt.Errorf("line %d: remote host is invalid", d.Line)
	}
	if _, err := netip.ParseAddr(strings.Trim(host, "[]")); err != nil {
		labels := strings.Split(strings.TrimSuffix(host, "."), ".")
		valid := len(labels) > 0
		for _, label := range labels {
			if label == "" || len(label) > 63 {
				valid = false
				break
			}
			for _, r := range label {
				if !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '-' && r != '_' {
					valid = false
					break
				}
			}
		}
		if !valid {
			return fmt.Errorf("line %d: remote host is invalid", d.Line)
		}
	}
	port, err := strconv.Atoi(d.Args[1])
	if err != nil || port < 1 || port > 65535 {
		return fmt.Errorf("line %d: remote port must be between 1 and 65535", d.Line)
	}
	if len(d.Args) >= 3 && !validProto(d.Args[2]) {
		return fmt.Errorf("line %d: remote protocol is unsupported", d.Line)
	}
	return nil
}

func validProto(proto string) bool {
	switch strings.ToLower(proto) {
	case "udp", "udp4", "udp6", "tcp", "tcp-client", "tcp4-client", "tcp6-client":
		return true
	default:
		return false
	}
}

func validDevice(dev string) bool {
	if len(dev) > 32 || (!strings.HasPrefix(dev, "tun") && !strings.HasPrefix(dev, "tap")) {
		return false
	}
	for _, r := range dev {
		if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != '-' && r != '_' && r != '.' {
			return false
		}
	}
	return true
}

func allRemotesHaveProto(directives []Directive) bool {
	remoteCount := 0
	for _, directive := range directives {
		if directive.Name == "remote" {
			remoteCount++
			if len(directive.Args) < 3 {
				return false
			}
		}
	}
	return remoteCount > 0
}

func validDirectiveName(s string) bool {
	if s == "" || len(s) > 64 {
		return false
	}
	for _, r := range s {
		if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != '-' && r != '_' {
			return false
		}
	}
	return true
}

func stripComment(line string) string {
	inSingle, inDouble, escaped := false, false, false
	for i, r := range line {
		if escaped {
			escaped = false
			continue
		}
		if r == '\\' {
			escaped = true
			continue
		}
		if r == '\'' && !inDouble {
			inSingle = !inSingle
			continue
		}
		if r == '"' && !inSingle {
			inDouble = !inDouble
			continue
		}
		if (r == '#' || r == ';') && !inSingle && !inDouble {
			return line[:i]
		}
	}
	return line
}

func splitDirective(line string) ([]string, error) {
	var fields []string
	var current strings.Builder
	inSingle, inDouble, escaped, active := false, false, false, false
	for _, r := range line {
		switch {
		case escaped:
			current.WriteRune(r)
			escaped = false
			active = true
		case r == '\\':
			escaped = true
			active = true
		case r == '\'' && !inDouble:
			inSingle = !inSingle
			active = true
		case r == '"' && !inSingle:
			inDouble = !inDouble
			active = true
		case unicode.IsSpace(r) && !inSingle && !inDouble:
			if active {
				fields = append(fields, current.String())
				current.Reset()
				active = false
			}
		default:
			current.WriteRune(r)
			active = true
		}
	}
	if escaped || inSingle || inDouble {
		return nil, errors.New("unterminated escape or quote")
	}
	if active {
		fields = append(fields, current.String())
	}
	return fields, nil
}

// Sanitize emits a deterministic profile containing only parsed directives
// and inline blocks. Comments and blank lines are removed; dangerous lines do
// not survive parsing unless they were deliberately allowlisted.
func Sanitize(cfg *Config) ([]byte, error) {
	if cfg == nil {
		return nil, errors.New("openvpn config is nil")
	}
	var out strings.Builder
	for _, entry := range cfg.entries {
		if entry.directive {
			directive := cfg.Directives[entry.index]
			if directive.Name == "persist-tun" {
				continue
			}
			out.WriteString(formatDirective(directive))
			out.WriteByte('\n')
		} else {
			block := cfg.InlineBlocks[entry.index]
			out.WriteByte('<')
			out.WriteString(block.Name)
			out.WriteString(">\n")
			out.WriteString(block.Content)
			if !strings.HasSuffix(block.Content, "\n") {
				out.WriteByte('\n')
			}
			out.WriteString("</")
			out.WriteString(block.Name)
			out.WriteString(">\n")
		}
	}
	if out.Len() == 0 {
		return nil, errors.New("openvpn config has no directives")
	}
	return []byte(out.String()), nil
}

func formatDirective(directive Directive) string {
	var out strings.Builder
	out.WriteString(directive.Name)
	for _, arg := range directive.Args {
		out.WriteByte(' ')
		out.WriteString(quoteArg(arg))
	}
	return out.String()
}

func quoteArg(arg string) string {
	if arg == "" {
		return `""`
	}
	if !strings.ContainsAny(arg, " \t\r\n\"'\\#;") {
		return arg
	}
	var out strings.Builder
	out.WriteByte('"')
	for _, r := range arg {
		if r == '"' || r == '\\' {
			out.WriteByte('\\')
		}
		out.WriteRune(r)
	}
	out.WriteByte('"')
	return out.String()
}

// WriteSanitized atomically writes a sanitized profile using mode 0600.
func WriteSanitized(path string, cfg *Config) error {
	contents, err := Sanitize(cfg)
	if err != nil {
		return err
	}
	if path == "" {
		return errors.New("output path is empty")
	}
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".openvpn-*.tmp")
	if err != nil {
		return fmt.Errorf("create temporary config: %w", err)
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return fmt.Errorf("secure temporary config permissions: %w", err)
	}
	if _, err := tmp.Write(contents); err != nil {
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
		return fmt.Errorf("install sanitized config: %w", err)
	}
	return nil
}

// IsDangerousDirective reports whether a directive can execute or load local
// code. It is exported so policy UIs can explain validation failures.
func IsDangerousDirective(name string) bool {
	name = strings.ToLower(strings.TrimPrefix(strings.TrimSpace(name), "--"))
	if name == "script-security" {
		return true
	}
	_, ok := dangerousDirectives[name]
	return ok
}

// WriteManaged leaves ping supervision to the command line.
func WriteManaged(path string, cfg *Config) error {
	profile := *cfg
	profile.entries = nil
	for _, entry := range cfg.entries {
		if entry.directive {
			switch cfg.Directives[entry.index].Name {
			case "ping", "ping-restart", "ping-exit", "keepalive", "remote-random-hostname":
				continue
			}
		}
		profile.entries = append(profile.entries, entry)
	}
	return WriteSanitized(path, &profile)
}
