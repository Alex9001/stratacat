package openvpn

import (
	"bufio"
	"context"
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
	input := bufio.NewReader(io.LimitReader(stdin, 4096))
	line, err := input.ReadSlice('\n')
	if err != nil {
		return errors.New("failed reading OpenVPN SOCKS settings")
	}
	var cfg ProxyConfig
	if err := json.Unmarshal(line, &cfg); err != nil || cfg.Username == "" || cfg.Password == "" {
		return errors.New("invalid OpenVPN SOCKS settings")
	}
	dialer, err := tunnelDialer(cfg)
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
	server := socks5.NewServer(socks5.Config{Username: cfg.Username, Password: cfg.Password, Dialer: dialer})
	if _, err := stdout.Write([]byte{1}); err != nil {
		return errors.New("failed signaling OpenVPN SOCKS readiness")
	}
	go func() {
		// The supervisor keeps stdin open for the lifetime of this proxy.
		// EOF also stops the proxy if the supervisor dies.
		_, _ = io.Copy(io.Discard, input)
		_ = server.Close()
	}()
	return server.Serve(listener)
}

func tunnelDialer(cfg ProxyConfig) (*net.Dialer, error) {
	ip, err := netip.ParseAddr(cfg.DNS)
	if err != nil || ip.Zone() != "" || !validDevice(cfg.Device) || len(cfg.Device) > 15 {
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
	dnsDialer := dialer
	dialer.Resolver = &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return dnsDialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), "53"))
		},
	}
	return &dialer, nil
}
