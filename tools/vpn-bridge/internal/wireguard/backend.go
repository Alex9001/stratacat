package wireguard

import (
	"context"
	"encoding/base64"
	"errors"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

type PeerStats struct {
	Handshake time.Time
	RX        uint64
}
type Backend interface {
	DialContext(context.Context, string, string) (net.Conn, error)
	Stats() (PeerStats, error)
	RequestHandshake() error
	Close()
}
type embedded struct {
	*netstack.Net
	dev  *device.Device
	peer *device.Peer
}

func newBackend(ctx context.Context, cfg Config) (Backend, error) {
	// Only the outer VPN endpoint is bootstrapped on the host.
	host, port, _ := net.SplitHostPort(cfg.Peer.Endpoint)
	if _, err := netip.ParseAddr(host); err != nil {
		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil || len(ips) == 0 {
			return nil, errors.New("unable to resolve WireGuard peer")
		}
		cfg.Peer.Endpoint = net.JoinHostPort(ips[0].Unmap().String(), port)
	}
	var addrs []netip.Addr
	for _, p := range cfg.Interface.Addresses {
		addrs = append(addrs, p.Addr())
	}
	mtu := cfg.Interface.MTU
	if mtu == 0 {
		mtu = 1420
	}
	tun, tnet, err := netstack.CreateNetTUN(addrs, cfg.Interface.DNS, mtu)
	if err != nil {
		return nil, errors.New("unable to create WireGuard netstack")
	}
	dev := device.NewDevice(tun, conn.NewDefaultBind(), device.NewLogger(device.LogLevelSilent, ""))
	if err = dev.IpcSet(cfg.FormatUAPI()); err != nil {
		dev.Close()
		return nil, errors.New("unable to configure WireGuard peer")
	}
	if err = dev.Up(); err != nil {
		dev.Close()
		return nil, errors.New("unable to activate WireGuard device")
	}
	publicKey, err := base64.StdEncoding.DecodeString(cfg.Peer.PublicKey)
	if err != nil || len(publicKey) != device.NoisePublicKeySize {
		dev.Close()
		return nil, errors.New("invalid WireGuard peer public key")
	}
	peer := dev.LookupPeer(device.NoisePublicKey(publicKey))
	if peer == nil {
		dev.Close()
		return nil, errors.New("WireGuard peer unavailable")
	}
	return &embedded{Net: tnet, dev: dev, peer: peer}, nil
}

func (b *embedded) Close() { b.dev.Close() }
func (b *embedded) Stats() (PeerStats, error) {
	text, err := b.dev.IpcGet()
	if err != nil {
		return PeerStats{}, err
	}
	return parsePeerStats(text)
}

func parsePeerStats(text string) (PeerStats, error) {
	var stats PeerStats
	var sec, nsec int64
	var hasSec, hasNsec, rx bool
	var err error
	for line := range strings.SplitSeq(text, "\n") {
		key, value, _ := strings.Cut(line, "=")
		switch key {
		case "last_handshake_time_sec":
			sec, err = strconv.ParseInt(value, 10, 64)
			hasSec = true
		case "last_handshake_time_nsec":
			nsec, err = strconv.ParseInt(value, 10, 64)
			hasNsec = true
		case "rx_bytes":
			stats.RX, err = strconv.ParseUint(value, 10, 64)
			rx = true
		}
		if err != nil {
			return PeerStats{}, errors.New("invalid WireGuard peer statistics")
		}
	}
	if !hasSec || !hasNsec || !rx {
		return PeerStats{}, errors.New("missing WireGuard peer statistics")
	}
	if nsec < 0 || nsec >= int64(time.Second) || sec < 0 {
		return PeerStats{}, errors.New("invalid WireGuard handshake time")
	}
	if sec != 0 || nsec != 0 {
		stats.Handshake = time.Unix(sec, nsec)
	}
	return stats, nil
}

func (b *embedded) RequestHandshake() error { return b.peer.SendHandshakeInitiation(false) }
