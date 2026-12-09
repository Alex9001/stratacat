# Stratacat 1.0

Stratacat is a Linux multi-profile privacy browser by CYBER FRACTURE (https://cyberfracture.com).
It builds on Firefox ESR 153.8.0, pinned in [upstream.lock](upstream.lock).
The downstream Firefox patches supply browser integration and branding.
[Enterprise policies](config/policies.json) set the browser-wide baseline.

## Isolation and extensions

Each profile uses a separate browsing context for its cookies, site storage,
and signed-in sessions. The operator manages these contexts from the same
Linux account. The isolation boundary is browser state. Host files, desktop
services, and installed native helpers are subject to the Linux account's
permissions.

Install KeePassXC-Browser and uBlock Origin through Firefox's add-on
manager. For password integration, enable browser integration in the
KeePassXC desktop app and register its Native Messaging manifest for Stratacat. uBlock Origin works alongside Firefox's Standard Enhanced Tracking
Protection. The packaged policies keep extensions, Native Messaging, WebAuthn,
WebRTC, and Firefox security feeds available. Firefox ESR 153 omits the
Pocket integration, and the policies turn off New Tab stories.
[KeePassXC browser integration](https://github.com/keepassxreboot/keepassxc/blob/develop/docs/topics/BrowserIntegration.adoc)

## Linux tunnel routing

- **Host tunnel.** Use OpenVPN or native WireGuard on Linux. Profiles without
  their own route follow the host routing table, including the host VPN's
  default or split routes.
- **Per-profile tunnel.** Assign the profile a dedicated tunnel route. For
  WireGuard, wireproxy can expose a loopback SOCKS5 endpoint for proxied
  browser requests. For OpenVPN, run the tunnel in a dedicated Linux network
  namespace and make its egress available to the profile through a scoped
  browser instance or proxy. A SOCKS proxy covers the requests sent through
  it. Use a tunnel-only network namespace for an instance that must also
  constrain DNS and direct WebRTC traffic.

## Build, test, and package

Install the Firefox Linux build dependencies, plus Bash, curl, Git, GNU
coreutils, tar with XZ support, and `flock`. The scripts use Python 3.12.
On Arch or Artix with a newer system Python, run `uv python install 3.12`
after installing uv.
[Firefox Linux build prerequisites](https://firefox-source-docs.mozilla.org/setup/linux_build.html)

From the repository root, with the downstream patches in `patches/*.patch`
and numbered in application order, run:

```bash
./scripts/fetch-upstream.sh
./scripts/apply-patches.sh --check
./scripts/apply-patches.sh
./scripts/build.sh
./scripts/test.sh
./scripts/package.sh
```

`fetch-upstream.sh` verifies the source archive against the lock file.
`apply-patches.sh --check` applies the series in a disposable extraction.
Applying it normally prepares a reusable tree under `build/`, keyed by the
source checksum and patch series. After a full build, run
`./scripts/build.sh --faster` for Mach's incremental frontend build.
`./scripts/test.sh` runs Firefox's enterprise-policy suite by default and
accepts explicit test paths relative to the Firefox source tree. Packaging
installs policies as `distribution/policies.json` and writes
`dist/stratacat-1.0-linux-$(uname -m).tar.xz`.

See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
