package socks5

import (
	"context"
	"encoding/binary"
	"io"
	"net"
	"net/netip"
	"testing"

	"golang.org/x/net/dns/dnsmessage"
)

func dnsResponse(t *testing.T, answer func(*dnsmessage.Message)) net.Conn {
	c, server := net.Pipe()
	go func() {
		defer server.Close()
		var size [2]byte
		if _, err := io.ReadFull(server, size[:]); err != nil {
			return
		}
		buf := make([]byte, binary.BigEndian.Uint16(size[:]))
		if _, err := io.ReadFull(server, buf); err != nil {
			return
		}
		var msg dnsmessage.Message
		if err := msg.Unpack(buf); err != nil {
			t.Error(err)
			return
		}
		msg.Response = true
		answer(&msg)
		reply, err := msg.AppendPack(make([]byte, 2))
		if err != nil {
			t.Error(err)
			return
		}
		binary.BigEndian.PutUint16(reply, uint16(len(reply)-2))
		server.Write(reply)
	}()
	return c
}

func TestInternalDNSExemptionIsLimitedToResolver(t *testing.T) {
	const dns = "10.64.0.1"
	calls := 0
	upstream := func(ctx context.Context, network, address string) (net.Conn, error) {
		calls++
		if address != "10.64.0.1:53" || network != "tcp" || calls != 1 {
			t.Fatalf("unexpected DNS dial %s %s", network, address)
		}
		return dnsResponse(t, func(msg *dnsmessage.Message) {
			if len(msg.Questions) != 1 || msg.Questions[0].Type != dnsmessage.TypeA || msg.Questions[0].Name.String() != "example.com." {
				t.Error("incorrect query", msg.Questions)
				return
			}

			msg.Answers = []dnsmessage.Resource{{Header: dnsmessage.ResourceHeader{Name: msg.Questions[0].Name, Class: dnsmessage.ClassINET}, Body: &dnsmessage.AResource{A: [4]byte{1, 1, 1, 1}}}}
		}), nil
	}
	resolver := TunnelResolver(upstream, []netip.Addr{netip.MustParseAddr(dns)}, true, false)
	s, err := New(Config{RequireCustomDialer: true, DialContext: upstream, Resolve: resolver, AllowIPv4: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, code := s.destination(context.Background(), dns, atypIPv4); code != repConnectionNotAllowed {
		t.Fatal("internal resolver accepted as SOCKS destination")
	}
	host, network, code := s.destination(context.Background(), "example.com", atypDomain)
	if host != "1.1.1.1" || network != "tcp4" || code != repSucceeded || calls != 1 {
		t.Fatal(host, network, code, calls)
	}
}

func TestTunnelResolverPartialFamilyFailure(t *testing.T) {
	for _, good := range []dnsmessage.Type{dnsmessage.TypeA, dnsmessage.TypeAAAA} {
		calls := 0
		dial := func(context.Context, string, string) (net.Conn, error) {
			calls++
			return dnsResponse(t, func(msg *dnsmessage.Message) {
				q := &msg.Questions[0]
				if q.Name.String() != "example.com." {
					t.Errorf("query name %q", q.Name.String())
				}

				q.Name = dnsmessage.MustNewName("EXample.CoM.")
				if q.Type != good {
					msg.RCode = dnsmessage.RCodeServerFailure
					return
				}
				answer := dnsmessage.Resource{Header: dnsmessage.ResourceHeader{Name: q.Name, Class: q.Class}}
				if good == dnsmessage.TypeA {
					answer.Body = &dnsmessage.AResource{A: [4]byte{1, 1, 1, 1}}
				} else {
					answer.Body = &dnsmessage.AAAAResource{AAAA: netip.MustParseAddr("2606:4700::1111").As16()}
				}
				msg.Answers = []dnsmessage.Resource{answer}
			}), nil
		}
		resolve := TunnelResolver(dial, []netip.Addr{netip.MustParseAddr("10.64.0.1")}, true, true)
		ips, err := resolve(context.Background(), "eXaMple.COM")
		want := "1.1.1.1"
		if good == dnsmessage.TypeAAAA {
			want = "2606:4700::1111"
		}
		if err != nil || len(ips) != 1 || ips[0].String() != want || calls != 2 {
			t.Fatalf("queries %d: ips %v, err %v", calls, ips, err)
		}
	}
}
