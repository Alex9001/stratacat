<p align="center"><img src="docs/stratacat-logo.png" width="140" alt="Stratacat logo"></p>

<h1 align="center">STRATACAT 1.1</h1>

<p align="center">Multi-profile privacy browser with fail-closed per-profile VPNs, 4-tier Airgap hardening, Gecko paint-time Stealth Dark Mode, geolocation &amp; Referer spoofing, and a native 26-tool background AI agent — by CYBER FRACTURE.</p>

<p align="center"><img src="docs/stratacat-preview.png" alt="Stratacat preview banner"></p>

<p align="center">
  <a href="https://github.com/Alex9001/stratacat/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/Alex9001/stratacat/ci.yml?branch=main&amp;label=CI" alt="CI status on main"></a>
  <a href="https://github.com/Alex9001/stratacat/releases/latest"><img src="https://img.shields.io/github/v/release/Alex9001/stratacat?label=Latest%20Release" alt="Latest release"></a>
  <a href="https://github.com/Alex9001/stratacat/releases"><img src="https://img.shields.io/github/downloads/Alex9001/stratacat/total?label=Total%20Downloads" alt="Total downloads"></a>
  <a href="https://github.com/Alex9001/stratacat/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MPL--2.0-8b5cf6" alt="License MPL-2.0"></a>
  <a href="https://github.com/Alex9001/stratacat/blob/main/upstream.lock"><img src="https://img.shields.io/badge/base-Firefox%20ESR%20153.9.0-ff7139" alt="Base Firefox ESR 153.9.0"></a>
  <a href="#install"><img src="https://img.shields.io/static/v1?label=platforms&amp;message=Linux%20.deb%20%2F%20Arch%20%2F%20Alpine%20.apk%20%7C%20macOS%20.dmg%20%7C%20Windows%20.zip&amp;color=06b6d4" alt="Platforms: Linux deb, Arch, Alpine apk, macOS dmg, Windows zip"></a>
</p>

<p align="center">
  <a href="https://cyberfracture.com">Website</a> ·
  <a href="https://github.com/Alex9001/stratacat/releases">Releases</a> ·
  <a href="#why-stratacat">Compare</a> ·
  <a href="#features">Features</a> ·
  <a href="#fail-closed-per-profile-vpn">Fail-Closed VPN</a> ·
  <a href="#stealth-dark-mode">Stealth Dark Mode</a> ·
  <a href="#background-ai-agent">AI Agent</a> ·
  <a href="#install">Install</a> ·
  <a href="#security--isolation-model">Security</a>
</p>

## Adaptive Dark & Light Studio Tinting

Every brand profile tints the entire browser chrome into its own studio palette so the active session is unmistakable at a glance — or flip **Single Profile Mode** to hide the slim 36 px rail whenever you want a focused full-width workspace.

<table>
  <tr>
    <th width="50%">Dark studio · Slim 36 px rail</th>
    <th width="50%">Light studio · Adaptive chrome tint</th>
  </tr>
  <tr>
    <td><img src="docs/stratacat-dark-workspace.png" alt="Stratacat dark workspace with native title bar, slim 36px profile rail, profile-tinted toolbar, and flush bottom tabs"></td>
    <td><img src="docs/stratacat-light-workspace.png" alt="Stratacat light workspace with native title bar, slim 36px profile rail, adaptive rose chrome tint, and flush bottom tabs"></td>
  </tr>
</table>

## Why Stratacat?

<p align="center"><img src="docs/stratacat-comparison-poster.jpg" alt="Stratacat 1.1 comparison poster vs LibreWolf, Floorp, Waterfox, and Firefox"></p>

Focused strictly on isolation, egress control, privacy, and local automation capabilities where Stratacat goes beyond stock Firefox and mainstream forks *(competitor feature status checked against official documentation in December 2026; **—** indicates no equivalent built-in feature documented)*:

| Capability | Stratacat 1.1.0 | LibreWolf | Floorp | Waterfox | Firefox |
| --- | :---: | :---: | :---: | :---: | :---: |
| **Per-profile fail-closed VPN** *(BYO WireGuard userspace or Linux OpenVPN netns, remote SOCKS5 DNS, Gecko C++ proxy/socket/DNS/WebRTC/LAN guards, kill switch &amp; provenance lock)* | **✅ Built-in** | ❌ — | ⚠️ Firefox VPN only *(no BYO per-workspace tunnel)* | ❌ — *(Oblivious DNS only)* | ⚠️ Built-in VPN *(no BYO per-container tunnel/provenance lock)* |
| **Multi-brand workspaces in one profile** *(isolated cookies/storage, per-brand bookmark folders &amp; toolbars, downloads, file-picker roots, studio chrome tinting, slim rail + Single Profile Mode)* | **✅ Built-in** | ⚠️ Separate OS profiles only | ⚠️ Workspaces + optional containers *(no per-workspace file roots/tinting)* | ⚠️ Separate OS profiles or basic containers | ⚠️ Separate OS profiles or basic containers |
| **Per-brand RFP, Geolocation &amp; Referer suite** *(per-profile RFP, RFP-linked letterboxing, UTC, strict FPI, live Geolocation API spoofing on Direct &amp; VPN, 7-mode HTTP `Referer` spoofing)* | **✅ Per-profile** | ⚠️ Global RFP/letterboxing *(no per-profile Geo/Referer spoofing UI)* | ❌ — | ⚠️ Global ETP &amp; referrer policy *(no per-container spoofing)* | ⚠️ Global ETP &amp; advanced RFP *(no per-container suite)* |
| **4-tier Airgap hardening &amp; RemoteSettings gate** *(`Airgap` default / `Vault` / `Daily` / `Open` presets, HTTPS-validated custom endpoints, stripped telemetry/Nimbus/AIWindow)* | **✅ 4-tier gate** | ⚠️ Single hardened preset *(selected Mozilla updates active)* | ⚠️ Telemetry off *(no tiered RemoteSettings gate)* | ⚠️ Telemetry off *(no tiered RemoteSettings gate)* | ❌ — *(opt-out controls &amp; enterprise policies only)* |
| **RFP-safe paint-time Stealth Dark Mode** *(Gecko paint-time darkening under RFP, per-brand defaults, per-site tuning, palettes &amp; auto-skip without extensions)* | **✅ Built-in** | ❌ — *(RFP forces light scheme)* | ❌ — *(UI themes only)* | ❌ — *(UI palettes only)* | ❌ — *(website preference only)* |
| **Native background AI Agent** *(authenticated local endpoint, 26-tool MCP stdio &amp; CLI, isolated virtual input, cross-platform upload broker, 1-click tab sharing)* | **✅ Built-in** | ❌ — | ❌ — | ❌ — | ⚠️ WebDriver/BiDi &amp; Smart Window *(no local MCP + tab share)* |
| **Preconfigured uBlock Origin + LocalCDN** *(both pinned &amp; bundled with enterprise coexistence rules out of the box)* | **✅ Coexistence pair** | ⚠️ uBlock Origin only | ❌ — *(manual install)* | ⚠️ Built-in static blocker *(no LocalCDN)* | ❌ — *(manual install)* |
| **Automated security backport pipeline** *(in-tree Mozilla advisory/Bugzilla, Tor BaseBrowser &amp; Konform patch triage + signed ESR verifier)* | **✅ In-tree** | ⚠️ Distro/downstream tracking | ⚠️ Downstream rebase | ⚠️ Downstream rebase | ✅ Upstream source |

## Features

### Multi-Brand Workspace Isolation & Single Profile Mode

- **Separate sign-ins and browser state in one window.** Each brand is a Gecko `UserContextId`-backed workspace with dedicated cookie and site storage jars, isolated bookmark folders and toolbar views, separate download paths, and profile-scoped file-picker roots. *(Places browsing history is locked off globally by policy.)*
- **Slim 36 px profile rail + Single Profile Mode.** Switch brands instantly from a compact 36 px rail with priority badge overflow (`+N`), or toggle **Single Profile Mode** (`Settings → Tabs and browsing`, View → Toolbars, or toolbar right-click) to hide the rail while preserving active profile isolation, new-window profile inheritance, and live address-bar VPN fallback warnings.
- **Studio chrome & keyboard-first navigation.** First paint hydrates the active studio tint synchronously to avoid startup flash, with clean rectangular chrome and flush bottom tabs. Use `Ctrl+K` or `Ctrl+E` for native search and `Ctrl+Alt+K` for the quick brand switcher.

### Fail-Closed Per-Profile VPN

`stratacat-vpn-bridge` runs **WireGuard** in-process via `wireguard-go` and its userspace TCP/IP stack (works on Linux, macOS, and Windows without kernel modules). On Linux, **OpenVPN** runs inside a dedicated **per-tunnel network namespace** with exclusive namespace reservation and default-DROP `iptables`/`ip6tables` rules. Explicit SOCKS5 and HTTP proxy routes are also supported separately from managed tunnels. [VPN bridge documentation](tools/vpn-bridge/README.md)

| Ring | Fail-closed enforcement for VPN-required profiles |
| --- | --- |
| **1 · Proxy, Remote DNS &amp; Config Integrity** | VPN-required profiles lock to their assigned tunnel proxy and resolve destination hostnames remotely over SOCKS5 through the tunnel *(the host resolver may still resolve the VPN endpoint hostname itself)*. Config imports enforce strict byte caps (`128 KiB` WireGuard, `1 MiB` OpenVPN) before persistence, and `BrandTunnelManager` re-verifies the stored SHA-256 digest before starting the bridge — failing closed on tampering even if `failClosed` was previously unchecked. |
| **2 · Gecko C++ Network Guards** | `BrandPrivacyPolicy` enforces hard blocks at the proxy (`nsProtocolProxyService`), socket (`nsSocketTransport2`), DNS (`nsDNSService2`), and WebRTC (`PeerConnectionImpl`) layers — rejecting conflicting container identities, direct fallbacks, native destination DNS lookups, WebRTC leaks, and private/LAN access for VPN-bound contexts. |
| **3 · Kill Switch &amp; Provenance Lock** | A process-wide gate blocks VPN-required loads at startup and on disconnect, showing `BrandNetError` and automatically reloading verified GET pages once the tunnel reconnects. Downgrading a brand with saved VPN provenance to Direct while retaining its cookies/storage requires an explicit, revision-bound confirmation (and surfaces a persistent address-bar warning, including in Single Profile Mode). |

### 4-Tier Profile Hardening & RemoteSettings Egress Gate

Choose your exact egress posture during first-run onboarding or anytime in **Settings → Privacy & Security → Profile Hardening**:

| Tier | RemoteSettings &amp; external services | Tradeoff &amp; best use |
| --- | --- | --- |
| **Airgap** *(default)* | Disables RemoteSettings network access and background Mozilla service endpoints completely; loads packaged offline dumps only. | Zero background Mozilla egress. *Note: disables online Safe Browsing list updates and locks OCSP off; switch to **Vault** when you want signed security list updates.* |
| **Vault** | Allows only signed, security-focused RemoteSettings collections (CRLite/OneCRL, certificate intermediates, public suffix/blocklists) over HTTPS-validated endpoints. | Minimal external trust while keeping revocation and security metadata fresh. |
| **Daily** | Adds compatibility collections and optional web features (e.g., WebGPU) while keeping telemetry, Nimbus, and Mozilla AI disabled. | Balanced daily browsing with strong egress hygiene. |
| **Open** | Unlocks RemoteSettings collections (still excluding blocked telemetry/Nimbus/AI collections) and custom HTTPS service overrides. | Useful for troubleshooting site compatibility or custom self-hosted mirrors. |

Across **all four tiers**, enterprise policies and source patches strip or lock off Mozilla Telemetry, Studies/Nimbus, Pocket, Firefox Home, and Mozilla AIWindow/Smart Window integrations (while keeping Stratacat's opt-in local agent independent). RemoteSettings enforces HTTPS validation on configured servers, server-discovered attachment CDNs, fetches, and redirects.

### Per-Brand Privacy, Geolocation & HTTP Referer Controls

- **Per-profile controls at the top of Settings → Privacy & Security.** Toggle Resist Fingerprinting (RFP), RFP-linked Letterboxing (auto-enabled with RFP unless explicitly opted out), UTC timezone spoofing, Dynamic Theme, strict First-Party Isolation (`privacy.firstparty.isolate`), Beacon API mocking (`navigator.sendBeacon`), Geolocation &amp; GeoClue controls, and separate Screen / Video Wake Lock toggles per brand. Unknown brand-range contexts fail closed on geolocation and network lookup until policy loads.
- **Geolocation API spoofing on Direct &amp; VPN.** Paste decimal coordinates, DMS/DDM coordinates, a `geo:` URI, or a Google Maps, OpenStreetMap, Bing Maps, or Apple Maps link. Gecko synthesizes positions in-process and pushes live updates to active `watchPosition` watchers; clearing coordinates while spoofing is active fails closed with `PERMISSION_DENIED`.
- **7-mode HTTP `Referer` policy.** Configure per-brand or default behavior across *Inherit*, *Default*, *Strict trim*, *Same-origin only*, *Strip*, *Target-origin spoofing*, and *Custom-origin spoofing* (canonical HTTP/HTTPS origin, method-aware cross-origin guard).

### Stealth Dark Mode

- **Gecko paint-time darkening under RFP.** Unlike dark-mode extensions that inject DOM styles or flip `prefers-color-scheme: dark`, Stratacat applies perceptual tone mapping directly in Gecko's paint pipeline during rendering — keeping RFP's uniform light `prefers-color-scheme` reporting intact in **Dynamic** and **Filter** modes (while explicit **Native** mode opts in to reporting dark preference to sites).
- **One-click Sun/Moon toggle &amp; per-site tuning.** Click the address-bar icon to toggle darkening for the current hostname and remember it automatically, or open the tuning popover to switch between **Off / Native / Dynamic / Filter**, pick built-in palettes, adjust brightness/contrast/sepia, and auto-skip sites that are already dark.

### Background AI Agent

- **Automate in the background without stealing focus.** Stratacat's native agent endpoint interacts with DOM elements using isolated virtual input while you keep working normally on the same machine.
- **One-click tab sharing &amp; visual indicator.** Toggle **Share with Agent** on any existing tab to grant access immediately — AI-active tabs display a clear highlight and can be returned with `release_tab` without closing them.
- **Cross-platform local transport &amp; file broker.** `stratacat-agent` connects locally over authenticated UNIX sockets on Linux &amp; macOS and authenticated IPv4 loopback TCP on Windows (capped concurrent clients + 5 s auth deadline), exposes **26 MCP tools** over stdio plus a standalone CLI, and stages file uploads safely within each profile's upload root (`openat2` on Linux amd64/arm64, native staging on macOS &amp; Windows). [Agent CLI &amp; MCP documentation](tools/agent-mcp/README.md)

### Built-In Extensions, Security Pipeline & Power-User Controls

- **uBlock Origin + LocalCDN coexistence.** Both extensions are pinned by SHA-256 in [`upstream.lock`](upstream.lock), bundled in `distribution/extensions`, and preconfigured via [`config/policies.json`](config/policies.json) so uBlock rules and LocalCDN resource redirection coexist cleanly.
- **Automated security backport triage.** [`scripts/security/harvest-security-feeds.py`](scripts/security/harvest-security-feeds.py) monitors Mozilla security advisories/Bugzilla, Tor BaseBrowser changes, and Konform patch queues (plus LibreWolf/Mullvad release signals), while [`scripts/security/check-upstream-esr.py`](scripts/security/check-upstream-esr.py) verifies Mozilla's PGP-signed ESR checksums and prunes landed backports automatically on ESR upgrades.
- **Power-user chrome.** Configurable right-click image search (Google Lens, Yandex, TinEye, Bing Visual Search, SauceNAO, IQDB, or custom `{url}` templates), address-bar suggestions, blank New Tab, Firefox Sidebar &amp; Picture-in-Picture removed, and KeePassXC Native Messaging support.

## Gallery

<table>
  <tr>
    <th width="50%">Gecko Paint-Time Stealth Dark Mode (under RFP)</th>
    <th width="50%">Single Profile Mode (Sidebar Hidden)</th>
  </tr>
  <tr>
    <td><img src="docs/stratacat-stealth-darkmode.png" alt="Bright webpage darkened live by Gecko paint-time Stealth Dark Mode under ResistFingerprinting with tuning popover and native title bar"></td>
    <td><img src="docs/stratacat-single-profile.png" alt="Stratacat Single Profile Mode with hidden profile rail and native title bar"></td>
  </tr>
</table>

<table>
  <tr>
    <th width="50%">Profile Hardening, Privacy &amp; Geolocation Spoofing</th>
    <th width="50%">Fail-Closed VPN Kill Switch</th>
  </tr>
  <tr>
    <td><img src="docs/stratacat-privacy-geospoof.png" alt="Privacy and Security settings showing 4-tier Profile Hardening and per-profile geolocation spoofing with native title bar"></td>
    <td><img src="docs/stratacat-vpn-killswitch.png" alt="Stratacat fail-closed VPN kill switch block page with native title bar"></td>
  </tr>
</table>

<table>
  <tr>
    <th width="50%">Configurable Right-Click Image Search</th>
    <th width="50%">Built-In uBlock Origin + LocalCDN</th>
  </tr>
  <tr>
    <td><img src="docs/stratacat-visual-search.png" alt="Stratacat Settings showing configurable Right-Click Image Search Services with native title bar"></td>
    <td><img src="docs/stratacat-addons.png" alt="Stratacat Add-ons Manager showing bundled uBlock Origin and LocalCDN with native title bar"></td>
  </tr>
</table>

## Architecture

```mermaid
flowchart LR
    Profiles["Brand profiles / Single Profile Mode"] -->|"Per-brand policy &amp; hardening tier"| Gecko["Gecko C++ BrandPrivacyPolicy + StealthDarkFilter"]
    Gecko -->|"Airgap / Vault / Daily / Open"| Egress["HTTPS RemoteSettings Egress Gate"]
    Gecko -->|"VPN traffic &amp; remote SOCKS5 DNS"| Bridge["stratacat-vpn-bridge"]
    Bridge --> WG["WireGuard userspace stack"]
    Bridge --> OVPN["OpenVPN per-tunnel Linux netns"]
    Profiles -->|"Agent permission &amp; shared tabs"| BrowserAgent["Browser agent endpoint"]
    BrowserAgent <-->|"Auth UNIX socket / Win loopback TCP"| Agent["stratacat-agent · 26-tool MCP &amp; CLI"]
```

## Install

Download verified **Stratacat v1.1.0** release packages and `SHA256SUMS` from the [Stratacat v1.1.0 release](https://github.com/Alex9001/stratacat/releases/tag/v1.1.0).

### Debian / Ubuntu (`.deb`)

```bash
curl -fLO https://github.com/Alex9001/stratacat/releases/download/v1.1.0/stratacat_1.1.0_amd64.deb
sudo apt install ./stratacat_1.1.0_amd64.deb
```

### Arch Linux (`.pkg.tar.zst`)

Install the prebuilt x86-64 package directly from the release, or build locally from [`packaging/arch/PKGBUILD`](packaging/arch/PKGBUILD):

```bash
curl -fLO https://github.com/Alex9001/stratacat/releases/download/v1.1.0/stratacat-1.1.0-1-x86_64.pkg.tar.zst
sudo pacman -U ./stratacat-1.1.0-1-x86_64.pkg.tar.zst
```

### Alpine Linux x86-64 (`musl` `.apk`)

```bash
curl -fLO https://github.com/Alex9001/stratacat/releases/download/v1.1.0/stratacat-1.1.0-r0.apk
sudo apk add --allow-untrusted ./stratacat-1.1.0-r0.apk
```

### macOS Apple Silicon (`.dmg`)

```bash
curl -fLO https://github.com/Alex9001/stratacat/releases/download/v1.1.0/stratacat-1.1.0-macos-arm64.dmg
open stratacat-1.1.0-macos-arm64.dmg
```

### Windows x86-64 (`.zip`)

Download [`stratacat-1.1.0-windows-x86_64.zip`](https://github.com/Alex9001/stratacat/releases/download/v1.1.0/stratacat-1.1.0-windows-x86_64.zip), verify its SHA-256 digest against `SHA256SUMS`, extract, and launch `stratacat.exe`.

### Portable Linux x86-64 (`.tar.xz`)

```bash
curl -fLO https://github.com/Alex9001/stratacat/releases/download/v1.1.0/stratacat-1.1.0-linux-x86_64.tar.xz
curl -fLO https://github.com/Alex9001/stratacat/releases/download/v1.1.0/SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing && tar -xJf stratacat-1.1.0-linux-x86_64.tar.xz
./stratacat/stratacat
```

From a source checkout, `./stratacat.sh` verifies `dist/SHA256SUMS`, unpacks into a content-hashed directory, registers desktop icons, and preserves your profile automatically.

### MCP & CLI Quickstart

Enable agent access in Stratacat, allow the target profile, and share any existing tab you want the agent to use. Add `stratacat-agent` to your `PATH` and configure your MCP client to launch the local stdio server:

```bash
stratacat-agent mcp
```

Call `session_start` once in your MCP client to open a session, or drive tabs directly from the CLI:

```bash
stratacat-agent discover
stratacat-agent --profile Work session start "README demo"
stratacat-agent open --block-media https://example.com
read -r -p 'Tab ID from open: ' TAB_ID
stratacat-agent extract --tab "$TAB_ID" --mode markdown --max-chars 12000
stratacat-agent snapshot --tab "$TAB_ID" --format compact --max-nodes 500
stratacat-agent session stop
```

See the [agent documentation](tools/agent-mcp/README.md) for `fetch`, `batch`, file uploads, and socket/loopback discovery.

## Build from Source

Install Firefox's platform build prerequisites plus Bash, curl, Git, GNU coreutils, tar with XZ support, `flock`, Go, and Python 3.12 (`uv python install 3.12` on distros with a newer default Python). [Firefox Linux build prerequisites](https://firefox-source-docs.mozilla.org/setup/linux_build.html)

```bash
./scripts/fetch-upstream.sh
./scripts/apply-patches.sh --check
./scripts/apply-patches.sh
STRATACAT_DISABLE_TESTS=1 STRATACAT_LTO=thin ./scripts/build.sh
```

Package for your target format:

```bash
./scripts/package.sh         # Portable Linux glibc or Alpine musl .tar.xz
./scripts/package-deb.sh     # Debian / Ubuntu .deb
./scripts/package-arch.sh    # Arch Linux .pkg.tar.zst
./scripts/package-alpine.sh  # Alpine Linux .apk
```

For multi-OS builds (`deb`, `arch`, `alpine`, `macos`, `windows`, and cross-compiled helpers), use [`scripts/build-buildlab.sh`](scripts/build-buildlab.sh).

## Security & Isolation Model

- **Browser boundary.** Brand profiles separate browser-managed state (`UserContextId` cookies/storage, bookmarks, downloads, file-picker roots) within one desktop account. Host files, desktop services, and native helpers still run with your OS account's permissions; file-picker roots and path checks are browser-level guardrails, not an OS filesystem sandbox.
- **Network boundary.** VPN-required profiles fail closed at startup, disconnect, and config-tamper detection until their assigned tunnel is verified ready. Explicit Direct profiles and acknowledged unprotected states follow the host routing table.
- **Agent boundary.** Browser control is restricted to local authenticated IPC (UNIX socket on Linux/macOS, IPv4 loopback TCP on Windows), explicitly permitted profiles, and agent-owned or user-shared tabs. Upload staging enforces the profile's upload root using `openat2` on Linux amd64/arm64 and native root-confined staging on macOS and Windows.
- **Reporting.** Follow the [security policy](.github/SECURITY.md) for vulnerabilities, or open [GitHub Issues](https://github.com/Alex9001/stratacat/issues) for bugs and feature requests.

## License & Credits

Stratacat 1.1 is built by **CYBER FRACTURE** on Mozilla **Firefox ESR 153.9.0**, pinned in [`upstream.lock`](upstream.lock). Stratacat's Firefox-derived code is licensed under [MPL-2.0](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and Firefox's `about:license` for third-party terms. [CYBER FRACTURE](https://cyberfracture.com)
