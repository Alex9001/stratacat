# Stratacat VPN bridge

WireGuard runs in process using wireguard-go and its userspace TCP/IP stack. Running an OpenVPN tunnel requires Linux, elevated privileges, `ip`, `iptables`, `ip6tables`, and `openvpn`.

```sh
go build -C tools/vpn-bridge -o stratacat-vpn-bridge ./cmd/brandbrowser-vpn-bridge
tools/vpn-bridge/stratacat-vpn-bridge validate -type wireguard -config client.conf
tools/vpn-bridge/stratacat-vpn-bridge serve-control -addr 127.0.0.1:0 -token-file /path/to/token -workdir /path/to/state
```

Use `-socket /path/to/control.sock` for HTTP over a 0600 UNIX socket. The sidecar prints the selected address on startup. Every API request needs an `Authorization: Bearer <token>` header. Tunnel requests and responses use JSON. The control bearer token may also be supplied with `STRATACAT_VPN_BRIDGE_TOKEN` (`BRANDBROWSER_VPN_BRIDGE_TOKEN` remains accepted).

| Request | Operation |
| --- | --- |
| `GET /health` | Report the sidecar version and health |
| `POST /validate` | Validate `type`, `config`, and optional `allow_dangerous` |
| `GET /tunnels` | List tunnel states |
| `POST /tunnels` | Start a tunnel using `id`, `type`, and `config` |
| `POST /tunnels/{id}/reverify` | Close active sessions and check tunnel liveness |
| `GET /tunnels/{id}` | Read tunnel state |
| `POST /tunnels/{id}/stop` | Stop a tunnel |
| `POST /tunnels/{id}/start` | Restart a tunnel with its saved profile |

Use `wireguard` or `openvpn` for `type` and send the profile text as `config`. Running tunnels return a loopback `endpoint` and SOCKS5 `username` and `password`. Use SOCKS5 domain requests for name resolution through the tunnel. Traffic is enabled after a WireGuard handshake or OpenVPN management confirmation. Blocked tunnels report a machine-readable `reason_code`.

For OpenVPN, supply `namespace` to use a dedicated existing namespace with uplink connectivity. The bridge sets default DROP policies for both IP families in that namespace. The default existing namespace is `bbvpn`. Alternatively, supply `host_interface` to create a namespace and use that interface as the IPv4 uplink. This mode needs `iptables`, enabled host IPv4 forwarding, and a host firewall that permits the forwarded traffic. Relative certificate and credential paths resolve in the work directory. SOCKS DNS uses the first IP-valued `dhcp-option DNS` in the profile, with `1.1.1.1` as the fallback.

To opt into an OpenVPN hook, name it in the request's `allow_dangerous` list and enable the same name with `serve-control -allow-openvpn-directive`. To run an external script that requires `script-security 2`, explicitly enable `script-security` as well.
