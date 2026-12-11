<p align="center"><img src="docs/stratacat-logo.png" width="140" alt="Stratacat logo"></p>

<h1 align="center">STRATACAT</h1>

<p align="center">Multi-profile privacy browser with fail-closed per-profile VPNs, geolocation spoofing, and a native background AI agent — by CYBER FRACTURE.</p>

<p align="center"><img src="docs/stratacat-preview.png" alt="Stratacat preview banner"></p>

<p align="center">
  <a href="https://github.com/Alex9001/stratacat/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/Alex9001/stratacat/ci.yml?branch=main&amp;label=CI" alt="CI status on main"></a>
  <a href="https://github.com/Alex9001/stratacat/releases/latest"><img src="https://img.shields.io/github/v/release/Alex9001/stratacat?label=Latest%20Release" alt="Latest release"></a>
  <a href="https://github.com/Alex9001/stratacat/releases"><img src="https://img.shields.io/github/downloads/Alex9001/stratacat/total?label=Total%20Downloads" alt="Total downloads"></a>
  <a href="https://github.com/Alex9001/stratacat/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MPL--2.0-8b5cf6" alt="License MPL-2.0"></a>
  <a href="https://github.com/Alex9001/stratacat/blob/main/upstream.lock"><img src="https://img.shields.io/badge/base-Firefox%20ESR%20153.9.0-ff7139" alt="Base Firefox ESR 153.9.0"></a>
  <a href="https://github.com/Alex9001/stratacat#install"><img src="https://img.shields.io/static/v1?label=platforms&amp;message=Linux%20.deb%20%2F%20Arch%20%2F%20tar.xz%20%7C%20macOS%20%26%20Windows%20build%20scripts&amp;color=475569" alt="Platforms: Linux .deb, Arch and tar.xz. macOS and Windows build scripts."></a>
</p>

<p align="center">
  <a href="https://cyberfracture.com">Website</a> ·
  <a href="https://github.com/Alex9001/stratacat/releases">Releases</a> ·
  <a href="#features">Features</a> ·
  <a href="#zero-leak-vpn">Zero-Leak VPN</a> ·
  <a href="#background-ai-agent">Background AI Agent</a> ·
  <a href="#install">Install</a> ·
  <a href="#build-from-source">Build from Source</a> ·
  <a href="#security--isolation-model">Security</a> ·
  <a href="https://github.com/Alex9001/stratacat/issues">Issues</a>
</p>

## Adaptive Dark & Light Studio Tinting

Every profile tints the entire browser chrome into its own studio palette—zero cross-account mix-ups.

<table>
  <tr>
    <th width="50%">Dark studio</th>
    <th width="50%">Light studio</th>
  </tr>
  <tr>
    <td><img src="docs/stratacat-dark-workspace.png" alt="Stratacat dark workspace with a profile-tinted toolbar and bottom tab strip"></td>
    <td><img src="docs/stratacat-light-workspace.png" alt="Stratacat light workspace with a profile-tinted toolbar and bottom tab strip"></td>
  </tr>
</table>

## One browser. Complete operational separation.

| Operator need | Stratacat capability |
| --- | --- |
| Multi-brand account separation | Dedicated cookie and storage jars, bookmark folders and toolbars, history, downloads, and file-picker roots for each brand. |
| Zero-leak VPN browsing | Per-profile WireGuard or OpenVPN with remote SOCKS5 DNS, Gecko network enforcement, and a fail-closed kill switch. |
| Location privacy on VPN & Direct | Set a per-profile browser geolocation on either route, with live updates to active location watchers. |
| Background AI automation | Share a tab in one click and drive it in the background via an authenticated local agent with 26 MCP tools. |
| Power-user browsing | Flush bottom tabs, native search and profile-switching shortcuts, and configurable right-click image search. |

## Features

### Multi-Profile Brand Isolation

- **Separate sign-ins and browser state.** Each brand gets a dedicated Gecko `UserContextId` for cookies and site storage, plus isolated bookmark folders and toolbar views, history, and downloads.
- **File-picker roots.** Native file pickers enforce the profile's configured upload and download roots.
- **Recognizable workspaces.** Studio accent tinting follows the active profile across the browser chrome, with custom monograms or logos and rectangular, flush bottom tabs. The first paint uses the studio tint to avoid a startup flash.
- **Keyboard-first navigation.** Use `Ctrl+K` or `Ctrl+E` for native search and `Ctrl+Alt+K` for the profile switcher.

### Zero-Leak VPN

The `stratacat-vpn-bridge` runs WireGuard in-process with wireguard-go and its userspace TCP/IP stack. On Linux, OpenVPN runs in a dedicated network namespace with default-DROP `iptables` and `ip6tables` policies. OpenVPN requires elevated privileges and the Linux networking tools. [VPN bridge documentation](tools/vpn-bridge/README.md)

| Ring | Fail-closed enforcement |
| --- | --- |
| **1 · Proxy and DNS** | A VPN profile locks to its assigned proxy and resolves hostnames remotely over SOCKS5 through the tunnel. A missing or unready route blocks requests. |
| **2 · Gecko C++** | `BrandPrivacyPolicy` enforces hard blocks against route bypass at the proxy, socket, DNS, and WebRTC layers, including local-network access. Enforcement runs through `nsProtocolProxyService`, `nsSocketTransport2`, `nsDNSService2`, and `PeerConnectionImpl`. |
| **3 · Kill switch and provenance** | A process-wide gate blocks VPN-required loads at startup and on disconnect. `BrandNetError` shows the block page and reloads it when the tunnel reconnects. A revision-bound VPN provenance guard blocks an unsafe downgrade to Direct so existing VPN cookies and storage stay clear of accidental real-IP correlation. |

### Per-Profile Privacy Controls & Geolocation Spoofing

- **Settings → Privacy & Security** puts Resist Fingerprinting, Letterboxing, UTC timezone spoofing, opt-in Dynamic Theme, strict First-Party Isolation, Beacon API mocking, Geolocation and GeoClue controls, and separate Screen and Video Wake Lock toggles in one place.
- **Spoof Geolocation works on Direct and VPN profiles.** Paste decimal coordinates, DMS or DDM coordinates, a `geo:` URI, or a Google Maps, OpenStreetMap, Bing Maps, or Apple Maps link.
- **Live updates inside Gecko.** Gecko synthesizes positions in-process and updates active `watchPosition` subscriptions when coordinates change. Clearing the coordinates while spoofing is enabled fails closed with `PERMISSION_DENIED`.

### Background AI Agent

- **Work in the background.** The native agent reads and interacts with the DOM without stealing desktop focus. It uses isolated virtual input and stages uploads through the profile's file broker.
- **Share individual tabs.** The one-click **Share with Agent** toggle gives the agent access to that tab. A visual highlight identifies AI-active tabs.
- **Keep tool calls compact.** Use `extract` for page content, `brand_fetch` for requests using the tab's profile cookies and cache, compact `snapshot` for element references, and `batch_actions` to combine steps.
- **Connect locally.** `stratacat-agent` connects to the browser over an authenticated UNIX socket and exposes 26 tools through its MCP stdio server. [Agent CLI and MCP documentation](tools/agent-mcp/README.md)

### Built-In Extensions & Power-User Controls

- **uBlock Origin and LocalCDN ship together** in `distribution/extensions`. Enterprise policy configures their coexistence and keeps Firefox's Standard Enhanced Tracking Protection as the baseline. [Enterprise policies](config/policies.json)
- **Right-click image search** supports Google Lens, Yandex, TinEye, Bing Visual Search, SauceNAO, IQDB, and custom service templates using `{url}`.
- **Configurable address-bar suggestions** work with Places history disabled. New Tab is blank. Firefox Home, Pocket, Sidebar, and Picture-in-Picture are disabled.
- **KeePassXC integration** connects KeePassXC-Browser to the desktop app through Native Messaging. Enable browser integration in KeePassXC and register its manifest for Stratacat. [KeePassXC browser integration](https://github.com/keepassxreboot/keepassxc/blob/develop/docs/topics/BrowserIntegration.adoc)

## Gallery

<table>
  <tr>
    <th width="50%">Privacy &amp; Geolocation Spoofing</th>
    <th width="50%">Fail-Closed Kill Switch</th>
  </tr>
  <tr>
    <td><img src="docs/stratacat-privacy-geospoof.png" alt="Privacy and Security settings with per-profile geolocation spoofing controls"></td>
    <td><img src="docs/stratacat-vpn-killswitch.png" alt="Stratacat block page shown when the profile VPN cannot carry traffic"></td>
  </tr>
</table>

<table>
  <tr>
    <th width="50%">Configurable Right-Click Image Search</th>
    <th width="50%">Built-In uBlock Origin + LocalCDN</th>
  </tr>
  <tr>
    <td><img src="docs/stratacat-visual-search.png" alt="Stratacat Settings showing configurable Right-Click Image Search Services"></td>
    <td><img src="docs/stratacat-addons.png" alt="Stratacat Add-ons Manager showing uBlock Origin and LocalCDN"></td>
  </tr>
</table>

## Architecture

```mermaid
flowchart LR
    Profiles["Brand profiles"] -->|"Per-profile network policy"| Gecko["Gecko C++ BrandPrivacyPolicy"]
    Gecko -->|"VPN traffic and remote DNS"| Bridge["stratacat-vpn-bridge"]
    Bridge --> WG["WireGuard userspace stack"]
    Bridge --> OVPN["OpenVPN Linux network namespace"]
    Profiles -->|"Agent permission and shared tabs"| BrowserAgent["Browser agent endpoint"]
    BrowserAgent <-->|"Authenticated UNIX socket"| Agent["stratacat-agent · 26-tool MCP"]
```

## Install

**Stratacat v1.0.0 ships Linux x86-64 binaries** for Debian and Ubuntu, Arch Linux, and portable use. [Stratacat v1.0.0 release](https://github.com/Alex9001/stratacat/releases/tag/v1.0.0)

### Debian / Ubuntu

```bash
curl -fLO https://github.com/Alex9001/stratacat/releases/download/v1.0.0/stratacat_1.0.0_amd64.deb
sudo apt install ./stratacat_1.0.0_amd64.deb
```

### Arch Linux

Install the prebuilt x86-64 package directly from the release, or build from the checked-in [Arch PKGBUILD](packaging/arch/PKGBUILD):

```bash
curl -fLO https://github.com/Alex9001/stratacat/releases/download/v1.0.0/stratacat-1.0.0-1-x86_64.pkg.tar.zst
sudo pacman -U ./stratacat-1.0.0-1-x86_64.pkg.tar.zst
```

### Portable Linux x86-64

Download the `.tar.xz` archive and `SHA256SUMS` from the release, verify the checksum, and launch directly:

```bash
curl -fLO https://github.com/Alex9001/stratacat/releases/download/v1.0.0/stratacat-1.0-linux-x86_64.tar.xz
curl -fLO https://github.com/Alex9001/stratacat/releases/download/v1.0.0/SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing && tar -xJf stratacat-1.0-linux-x86_64.tar.xz
./stratacat/stratacat
```

From a source checkout, `./stratacat.sh` verifies `dist/SHA256SUMS`, unpacks into a content-hashed directory, registers desktop icons, and preserves your profile automatically.

### Windows & macOS source builds

Windows x86-64 and macOS arm64/x86-64 have in-tree mozconfigs (`config/mozconfig.windows-x86_64`, `config/mozconfig.macos-arm64`, `config/mozconfig.macos-x86_64`), packaging scripts ([Windows packaging](scripts/package-windows.ps1) · [macOS packaging](scripts/package-macos.sh)), and cross-compiling Go helpers (`stratacat-vpn-bridge` and `stratacat-agent`). Use [BuildLab orchestration](scripts/build-buildlab.sh) from the repository root:

```bash
./scripts/build-buildlab.sh status
./scripts/build-buildlab.sh windows
./scripts/build-buildlab.sh macos
./scripts/build-buildlab.sh helpers
```

### MCP and CLI quickstart

Enable agent access in Stratacat, allow the target profile, and share any existing tab you want the agent to use. Add `stratacat-agent` to your `PATH` and configure your MCP client to launch the local stdio server with this command.

```bash
stratacat-agent mcp
```

Call `session_start` once in the MCP client to open a session. For CLI use, the sequence below discovers the running browser, starts a session, and opens a background tab. Replace `Work` with your profile name.

```bash
stratacat-agent discover
stratacat-agent --profile Work session start "README demo"
stratacat-agent open --block-media https://example.com
```

Use the tab ID returned by `open` to extract content or get a compact list of element references.

```bash
read -r -p 'Tab ID from open: ' TAB_ID
stratacat-agent extract --tab "$TAB_ID" --mode markdown --max-chars 12000
stratacat-agent snapshot --tab "$TAB_ID" --format compact --max-nodes 500
stratacat-agent session stop
```

See the [agent documentation](tools/agent-mcp/README.md) for `fetch`, `batch`, uploads, and socket discovery.

## Build from Source

For Linux, install Firefox's build prerequisites plus Bash, curl, Git, GNU coreutils, tar with XZ support, `flock`, and Python 3.12. On Arch or Artix with a newer system Python, `uv python install 3.12` provides the required version. [Firefox Linux build prerequisites](https://firefox-source-docs.mozilla.org/setup/linux_build.html)

From the repository root, verify the pinned Firefox source, check and apply the patch series, build, and test.

```bash
./scripts/fetch-upstream.sh
./scripts/apply-patches.sh --check
./scripts/apply-patches.sh
./scripts/build.sh
./scripts/test.sh
```

`test.sh` runs the Firefox enterprise-policy suite by default and accepts test paths relative to the Firefox source tree. After a full build, `./scripts/build.sh --faster` runs Mach's incremental frontend build.

Run the packager for the format you need.

```bash
./scripts/package.sh       # Portable tar.xz
./scripts/package-deb.sh   # Debian / Ubuntu
./scripts/package-arch.sh  # Arch Linux
```

For Windows, macOS, and cross-platform helper builds, use [`scripts/build-buildlab.sh`](scripts/build-buildlab.sh).

## Security & Isolation Model

- **Browser boundary.** Brand profiles separate browsing state within one desktop account. Host files, desktop services, and native helpers still operate with the account's OS permissions.
- **Network boundary.** VPN-required profiles fail closed until their assigned tunnel is ready. Direct profiles follow the host routing table, including any host VPN routes.
- **Agent boundary.** Browser access is scoped to permitted profiles and agent-owned or explicitly shared tabs. Upload staging uses the profile's configured root and requires Linux with `openat2`.
- **Reporting.** Follow the [security policy](.github/SECURITY.md) for vulnerabilities. Use [GitHub Issues](https://github.com/Alex9001/stratacat/issues) for bug reports and feature requests.

## License & Credits

Stratacat 1.1 is built by **CYBER FRACTURE** on Mozilla **Firefox ESR 153.9.0**, pinned in [`upstream.lock`](upstream.lock). Stratacat's Firefox-derived code is licensed under [MPL-2.0](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and Firefox's `about:license` for third-party terms. [CYBER FRACTURE](https://cyberfracture.com)
