# Third-party notices

Stratacat 1.0 (by CYBER FRACTURE, https://cyberfracture.com) is based on Mozilla Firefox ESR 153.8.0
(`153.8.0esr` in [upstream.lock](upstream.lock)). Firefox source covered by
the Mozilla Public License 2.0 uses the terms in [LICENSE](LICENSE).
Firefox includes components with their own license terms. See Firefox's
`about:license` and the notices in the pinned upstream source.
[Mozilla source release](https://releases.mozilla.org/pub/firefox/releases/153.8.0esr/source/)

## Bundled extensions and dependencies

The extension versions and signed XPI checksums are pinned in
[upstream.lock](upstream.lock).

| Project | License | Purpose |
| --- | --- | --- |
| [uBlock Origin](https://github.com/gorhill/uBlock) 1.77.4 | GPL-3.0 | Filters ads, trackers, and other web content. |
| [LocalCDN](https://codeberg.org/nobody/LocalCDN) 2.6.87 | MPL-2.0 | Replaces supported requests to public CDNs with local resources. |
| [wireguard-go](https://git.zx2c4.com/wireguard-go/tree/LICENSE) | MIT | Implements WireGuard in userspace for the Stratacat VPN bridge. |

## Optional user-installed extensions

| Project | License | Purpose |
| --- | --- | --- |
| [KeePassXC-Browser](https://github.com/keepassxreboot/keepassxc-browser) | GPL-3.0 | Connects to the separately installed KeePassXC desktop application through Native Messaging. |

## Optional Linux VPN tooling

| Project | License | Purpose |
| --- | --- | --- |
| [wireproxy](https://github.com/windtf/wireproxy/blob/master/LICENSE) | ISC | Userspace WireGuard client that can expose a local SOCKS5 proxy for a brand. |
| [WireGuard Linux tooling](https://git.zx2c4.com/wireguard-tools/tree/COPYING) | GNU GPL v2 | Configures native WireGuard interfaces, including host tunnels. |
| [OpenVPN Community](https://github.com/OpenVPN/openvpn/blob/master/COPYING) | GNU GPL v2 with linking exceptions described in `COPYING` | Provides host or scoped OpenVPN tunnels. |

Optional extensions and Linux VPN tools are installed separately under their
upstream terms.
