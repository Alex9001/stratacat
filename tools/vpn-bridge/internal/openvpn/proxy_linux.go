package openvpn

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/netip"
	"os"
	"syscall"

	"brandbrowser/tools/vpn-bridge/internal/socks5"
)

func ServeProxy(stdin io.Reader, stdout io.Writer) error {
	server, input, err := readProxySettings(stdin)
	if err != nil {
		return err
	}
	file := os.NewFile(3, "OpenVPN SOCKS listener")
	listener, err := net.FileListener(file)
	_ = file.Close()
	if err != nil {
		return errors.New("failed opening OpenVPN SOCKS listener")
	}
	defer listener.Close()
	if _, err := stdout.Write([]byte{1}); err != nil {
		return errors.New("failed signaling OpenVPN SOCKS readiness")
	}
	go controlProxy(input, server)
	return server.Serve(listener)
}

func controlProxy(input *bufio.Reader, server *socks5.Server) {
	defer server.Close()
	for {
		signal, err := input.ReadByte()
		if err != nil {
			return
		}
		switch signal {
		case 'R':
			server.ResetKillSwitch()
		case 'K':
			server.TripKillSwitch()
		}
	}
}

func tunnelServer(cfg ProxyConfig) (*socks5.Server, error) {
	ip, err := netip.ParseAddr(cfg.DNS)
	if err != nil || !validTunnelIP(ip) || !validDevice(cfg.Device) || len(cfg.Device) > 15 {
		return nil, errors.New("invalid OpenVPN SOCKS device or DNS settings")
	}
	// Every upstream socket, including DNS, is bound to the tunnel. If the
	// tunnel is unavailable the socket cannot use the namespace's uplink.
	dialer := net.Dialer{Control: func(_, _ string, raw syscall.RawConn) error {
		var sockErr error
		if err := raw.Control(func(fd uintptr) {
			sockErr = syscall.SetsockoptString(int(fd), syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE, cfg.Device)
		}); err != nil {
			return err
		}
		return sockErr
	}}
	return socks5.New(socks5.Config{StartTripped: true, RequireCustomDialer: true, RequireAuth: true,
		Username: cfg.Username, Password: cfg.Password, DialContext: dialer.DialContext,
		Resolve: socks5.TunnelResolver(dialer.DialContext, []netip.Addr{ip.Unmap()}, true, true)})
}

// Limit the settings record, then join any prefetched commands to the
// original stream so the control pipe remains live for the child's lifetime.
func readProxySettings(stdin io.Reader) (*socks5.Server, *bufio.Reader, error) {
	const limit = 4096
	first := bufio.NewReaderSize(io.LimitReader(stdin, limit), limit)
	line, err := first.ReadSlice('\n')
	if err != nil {
		return nil, nil, errors.New("failed reading OpenVPN SOCKS settings")
	}
	var cfg ProxyConfig
	if err = json.Unmarshal(line, &cfg); err != nil || cfg.Username == "" || cfg.Password == "" {
		return nil, nil, errors.New("invalid OpenVPN SOCKS settings")
	}
	server, err := tunnelServer(cfg)
	if err != nil {
		return nil, nil, err
	}
	return server, bufio.NewReader(io.MultiReader(first, stdin)), nil
}
