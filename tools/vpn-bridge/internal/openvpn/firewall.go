package openvpn

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"strconv"
	"strings"

	"brandbrowser/tools/vpn-bridge/internal/childprocess"
)

// Remote describes the only outer flow allowed to leave the tunnel interface.
type Remote struct {
	Addr             netip.Addr
	Port             uint16
	Proto, Interface string
}

// PinRemotes resolves only VPN transport endpoints on the host, then replaces
// the profile names with the exact addresses used in the firewall.
func PinRemotes(ctx context.Context, cfg *Config, opts NetnsOptions) ([]Remote, error) {
	if opts.HostInterface == "" && !validNamespace(opts.Namespace) {
		return nil, errors.New("network namespace name is invalid")
	}
	proto := "udp"
	for _, d := range cfg.Directives {
		if d.Name == "proto" {
			proto = strings.ToLower(d.Args[0])
		}
	}
	var pins []Remote
	for _, d := range cfg.Directives {
		if d.Name != "remote" {
			continue
		}
		transport := proto
		if len(d.Args) == 3 {
			transport = strings.ToLower(d.Args[2])
		}
		host := strings.Trim(d.Args[0], "[]")
		network := "ip"
		if strings.Contains(transport, "6") {
			network = "ip6"
		} else if strings.Contains(transport, "4") || opts.HostInterface != "" {
			network = "ip4"
		}
		ips, err := net.DefaultResolver.LookupNetIP(ctx, network, host)
		if err != nil || len(ips) == 0 {
			return nil, errors.New("unable to pin OpenVPN remote")
		}
		ip := ips[0].Unmap()
		if !validTunnelIP(ips[0]) {
			return nil, errors.New("invalid OpenVPN remote address")
		}
		if opts.HostInterface != "" && ip.Is6() {
			return nil, errors.New("managed OpenVPN uplink requires an IPv4 remote")
		}
		port, _ := strconv.ParseUint(d.Args[1], 10, 16)
		iface := ""
		if opts.HostInterface == "" {
			binary := opts.IPBinary
			if binary == "" {
				binary = "ip"
			}
			data, err := childprocess.Command(ctx, binary, "-n", opts.Namespace, "-j", "route", "get", ip.String()).Output()
			var routes []struct{ Dev string }
			if err != nil || json.Unmarshal(data, &routes) != nil || len(routes) != 1 || !validInterface(routes[0].Dev) {
				return nil, errors.New("unable to identify namespace uplink")
			}
			iface = routes[0].Dev
		}
		d.Args[0] = ip.String()
		pins = append(pins, Remote{ip, uint16(port), transport[:3], iface})
	}
	return pins, nil
}

func firewallCommands(ip, ns, tun, veth string, remotes []Remote) ([]Command, error) {
	var rules []Command
	for _, table := range []string{"iptables", "ip6tables"} {
		add := func(args ...string) {
			rules = append(rules, Command{ip, append([]string{"netns", "exec", ns, table}, args...)})
		}
		for _, chain := range []string{"OUTPUT", "INPUT", "FORWARD"} {
			add("-P", chain, "DROP")
			// An existing namespace may already contain broader accept rules.
			add("-I", chain, "1", "-j", "DROP")
		}
		add("-I", "OUTPUT", "1", "-o", "lo", "-j", "ACCEPT")
		add("-I", "INPUT", "1", "-i", "lo", "-j", "ACCEPT")
		add("-I", "INPUT", "1", "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT")
		if tun != "" {
			add("-I", "OUTPUT", "1", "-o", tun, "-j", "ACCEPT")
		}
		for _, r := range remotes {
			iface := veth
			if iface == "" {
				iface = r.Interface
			}
			if !r.Addr.IsValid() || r.Addr.Zone() != "" || !validInterface(iface) || (r.Proto != "tcp" && r.Proto != "udp") || r.Port == 0 {
				return nil, errors.New("invalid pinned OpenVPN remote")
			}
			if r.Addr.Is6() != (table == "ip6tables") {
				continue
			}
			add("-I", "OUTPUT", "1", "-o", iface, "-d", r.Addr.String(), "-p", r.Proto, "--dport", strconv.Itoa(int(r.Port)), "-j", "ACCEPT")
		}
	}
	return rules, nil
}

// OpenVPN expands keepalive into ping/ping-restart. Emit one supervised
// pair and keep shorter user-provided intervals.
func (c *Config) pingIntervals() (int, int) {
	ping, restart := 10, 30
	limit := func(current *int, arg string) {
		n, err := strconv.Atoi(arg)
		if err == nil && n > 0 && n < *current {
			*current = n
		}
	}
	for _, d := range c.Directives {
		if len(d.Args) == 0 {
			continue
		}
		switch d.Name {
		case "ping":
			limit(&ping, d.Args[0])
		case "ping-restart", "ping-exit":
			limit(&restart, d.Args[0])
		case "keepalive":
			if len(d.Args) == 2 {
				limit(&ping, d.Args[0])
				limit(&restart, d.Args[1])
			}
		}
	}
	return ping, restart
}
