package socks5

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"strings"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

// TunnelResolver uses DNS over TCP on the configured tunnel interfaces. A
// direct DNS exchange avoids host search domains, hosts files and NSS.
func TunnelResolver(dial func(context.Context, string, string) (net.Conn, error), servers []netip.Addr, ipv4, ipv6 bool) func(context.Context, string) ([]netip.Addr, error) {
	return func(ctx context.Context, host string) ([]netip.Addr, error) {
		name, err := dnsmessage.NewName(strings.TrimSuffix(strings.ToLower(host), ".") + ".")
		if err != nil {
			return nil, err
		}
		var types []dnsmessage.Type
		if ipv4 {
			types = append(types, dnsmessage.TypeA)
		}
		if ipv6 {
			types = append(types, dnsmessage.TypeAAAA)
		}
		for _, server := range servers {
			if server.Is4() && !ipv4 || server.Is6() && !ipv6 {
				continue
			}
			var addresses []netip.Addr
			for _, typ := range types {
				queryCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
				records, err := queryDNS(queryCtx, dial, server, name, typ)
				cancel()
				if err != nil {
					continue
				}
				addresses = append(addresses, records...)
			}
			if len(addresses) > 0 {
				return addresses, nil
			}
		}
		return nil, errors.New("tunnel DNS unavailable")
	}
}

func queryDNS(ctx context.Context, dial func(context.Context, string, string) (net.Conn, error), server netip.Addr, name dnsmessage.Name, typ dnsmessage.Type) ([]netip.Addr, error) {
	var nonce [2]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, err
	}
	question := dnsmessage.Question{Name: name, Type: typ, Class: dnsmessage.ClassINET}
	query := dnsmessage.Message{Header: dnsmessage.Header{ID: binary.BigEndian.Uint16(nonce[:]), RecursionDesired: true}, Questions: []dnsmessage.Question{question}}
	packet, err := query.AppendPack(make([]byte, 2))
	if err != nil {
		return nil, err
	}
	binary.BigEndian.PutUint16(packet, uint16(len(packet)-2))
	conn, err := dial(ctx, "tcp", netip.AddrPortFrom(server, 53).String())
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	deadline, _ := ctx.Deadline()
	if err = conn.SetDeadline(deadline); err != nil {
		return nil, err
	}
	if _, err = conn.Write(packet); err != nil {
		return nil, err
	}
	var length [2]byte
	if _, err = io.ReadFull(conn, length[:]); err != nil {
		return nil, err
	}
	response := make([]byte, binary.BigEndian.Uint16(length[:]))
	if _, err = io.ReadFull(conn, response); err != nil {
		return nil, err
	}
	var msg dnsmessage.Message
	if err = msg.Unpack(response); err != nil {
		return nil, err
	}
	if !msg.Response || msg.Truncated || msg.ID != query.ID || len(msg.Questions) != 1 || msg.RCode != dnsmessage.RCodeSuccess {
		return nil, errors.New("invalid tunnel DNS response")
	}
	got := msg.Questions[0]
	if !strings.EqualFold(got.Name.String(), question.Name.String()) || got.Type != question.Type || got.Class != question.Class {
		return nil, errors.New("unexpected tunnel DNS question")
	}
	var ips []netip.Addr
	for _, answer := range msg.Answers {
		switch body := answer.Body.(type) {
		case *dnsmessage.AResource:
			if typ == dnsmessage.TypeA {
				ips = append(ips, netip.AddrFrom4(body.A))
			}
		case *dnsmessage.AAAAResource:
			if typ == dnsmessage.TypeAAAA {
				ips = append(ips, netip.AddrFrom16(body.AAAA))
			}
		}
	}
	return ips, nil
}
