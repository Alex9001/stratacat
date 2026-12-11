#!/usr/bin/env python3
"""End-to-end native OS runtime verification for packaged Stratacat (macOS / Windows / Linux)."""
import http.server
import json
import os
import platform
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path


class ProbeHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def do_GET(self):
        if self.path.startswith("/geo"):
            body = b"<!doctype html><title>Stratacat Geo Probe</title><body>Geo Probe Ready</body>"
        elif self.path == "/agent":
            body = b"<!doctype html><title>Stratacat Agent Probe</title><body><h1>Hello From Stratacat Agent</h1><p>Native OS verification payload 42.</p></body>"
        else:
            body = b"<!doctype html><title>Stratacat</title><body>OK</body>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class Marionette:
    def __init__(self, port):
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=60)
        self.buf = b""
        self.mid = 0
        self._recv()

    def _recv(self):
        while b":" not in self.buf:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("Marionette socket closed")
            self.buf += chunk
        idx = self.buf.index(b":")
        n = int(self.buf[:idx])
        self.buf = self.buf[idx + 1 :]
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("Marionette truncated")
            self.buf += chunk
        data = self.buf[:n]
        self.buf = self.buf[n:]
        return json.loads(data.decode("utf-8"))

    def cmd(self, name, params=None):
        self.mid += 1
        mid = self.mid
        payload = json.dumps([0, mid, name, params or {}]).encode("utf-8")
        self.sock.sendall(f"{len(payload)}:".encode("ascii") + payload)
        while True:
            resp = self._recv()
            if resp[0] == 1 and resp[1] == mid:
                if resp[2] is not None:
                    raise RuntimeError(f"Marionette {name}: {resp[2]}")
                return resp[3]

    def chrome_async(self, script, args=None, timeout_ms=30000):
        self.cmd("Marionette:SetContext", {"value": "chrome"})
        return self.cmd(
            "WebDriver:ExecuteAsyncScript",
            {"script": script, "args": args or [], "scriptTimeout": timeout_ms},
        )["value"]

    def close(self):
        try:
            self.cmd("WebDriver:DeleteSession")
        except Exception:
            pass
        self.sock.close()


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def verify_vpn_bridge(bridge_bin: Path, tmp: Path):
    """Test stratacat-vpn-bridge health, WireGuard validation, OpenVPN platform reason, and -parent-eof teardown."""
    token = "test-token-native-os-verify-0123456789abcdef"
    workdir = tmp / "vpn-bridge-work"
    workdir.mkdir(parents=True, exist_ok=True)
    if os.name != "nt":
        os.chmod(workdir, 0o700)
    env = os.environ.copy()
    env["STRATACAT_VPN_BRIDGE_TOKEN"] = token
    proc = subprocess.Popen(
        [str(bridge_bin), "serve-control", "-addr", "127.0.0.1:0", "-workdir", str(workdir), "-parent-eof"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    try:
        line = proc.stdout.readline().strip()
        assert line.startswith("control address: "), f"Unexpected bridge output: {line!r} stderr={proc.stderr.read()}"
        addr = line.split("control address: ", 1)[1].strip()

        def req(method, path, body=None):
            data = json.dumps(body).encode("utf-8") if body is not None else None
            r = urllib.request.Request(
                f"http://{addr}{path}",
                data=data,
                method=method,
                headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            )
            try:
                with urllib.request.urlopen(r, timeout=10) as resp:
                    return resp.status, json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                return e.code, json.loads(e.read().decode("utf-8"))

        st, health = req("GET", "/health")
        assert st == 200 and health.get("ok") is True, f"Health failed: {st} {health}"

        wg_conf = (
            "[Interface]\n"
            "PrivateKey = aAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEA=\n"
            "Address = 10.66.66.2/32\n"
            "DNS = 1.1.1.1\n\n"
            "[Peer]\n"
            "PublicKey = bBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBM=\n"
            "Endpoint = 198.51.100.1:51820\n"
            "AllowedIPs = 0.0.0.0/0\n"
        )
        st, val = req("POST", "/validate", {"type": "wireguard", "config": wg_conf})
        assert st == 200 and val.get("valid") is True, f"WG validate failed: {st} {val}"

        # On non-Linux, OpenVPN must fail closed with ovpn_unsupported_platform
        ovpn_conf = "client\ndev tun\nproto udp\nremote 198.51.100.1 1194\n<ca>\nTEST\n</ca>\n"
        st, ovpn_res = req("POST", "/tunnels", {"id": "ovpn-test", "type": "openvpn", "config": ovpn_conf})
        if platform.system() != "Linux":
            reason = ovpn_res.get("reason_code") or ovpn_res.get("error", "")
            assert ovpn_res.get("reason_code") == "ovpn_unsupported_platform" or "Linux" in str(ovpn_res), (
                f"Expected ovpn_unsupported_platform on {platform.system()}, got {st} {ovpn_res}"
            )

        # Verify parent-EOF graceful exit
        proc.stdin.close()
        rc = proc.wait(timeout=15)
        assert rc == 0, f"VPN bridge did not exit cleanly on parent EOF: rc={rc}"
        return {"health": health, "wg_validate": True, "ovpn_check": ovpn_res, "parent_eof_rc": rc}
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def verify_agent_staging(agent_bin: Path, tmp: Path):
    """Test stratacat-agent stage-file natively (stage_darwin.go / stage_windows.go / stage_linux.go)."""
    root = tmp / "upload-root"
    dest = tmp / "staging-dest"
    root.mkdir(parents=True, exist_ok=True)
    dest.mkdir(parents=True, exist_ok=True)
    if os.name != "nt":
        os.chmod(root, 0o700)
        os.chmod(dest, 0o700)
    sample = root / "hello.txt"
    sample.write_text("stratacat-native-staging-ok\n", encoding="utf-8")

    res = subprocess.run(
        [str(agent_bin), "stage-file", "--root", str(root), "--path", "hello.txt", "--dest", str(dest), "--json"],
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert res.returncode == 0, f"stage-file failed: stdout={res.stdout} stderr={res.stderr}"
    staged_info = json.loads(res.stdout)
    staged_raw = staged_info.get("staged_path") or staged_info.get("stagedPath") or staged_info.get("path")
    assert staged_raw, f"Unexpected stage-file JSON: {staged_info}"
    staged_path = Path(staged_raw)
    assert staged_path.exists() and staged_path.read_text(encoding="utf-8") == "stratacat-native-staging-ok\n"

    # Verify traversal escape is rejected
    bad = subprocess.run(
        [str(agent_bin), "stage-file", "--root", str(root), "--path", "../escape.txt", "--dest", str(dest), "--json"],
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert bad.returncode != 0, "stage-file unexpectedly allowed ../ traversal"
    return {"staged_path": str(staged_path), "traversal_blocked": True}


def main():
    if len(sys.argv) < 2:
        print("Usage: verify_native_os.py <app_dir> [report_json]", file=sys.stderr)
        sys.exit(2)
    app_dir = Path(sys.argv[1]).resolve()
    report_path = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else None

    exe_suffix = ".exe" if os.name == "nt" else ""
    browser_bin = app_dir / f"stratacat{exe_suffix}"
    bridge_bin = app_dir / f"stratacat-vpn-bridge{exe_suffix}"
    agent_bin = app_dir / f"stratacat-agent{exe_suffix}"
    for b in (browser_bin, bridge_bin, agent_bin):
        assert b.is_file(), f"Missing binary: {b}"

    tmp = Path(tempfile.mkdtemp(prefix="stratacat-native-verify-")).resolve()
    results = {
        "platform": platform.platform(),
        "system": platform.system(),
        "machine": platform.machine(),
        "app_dir": str(app_dir),
    }

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ProbeHandler)
    http_port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    try:
        print("[1/4] Verifying native stratacat-vpn-bridge...")
        results["vpn_bridge"] = verify_vpn_bridge(bridge_bin, tmp)
        print("  PASS:", results["vpn_bridge"])

        print("[2/4] Verifying native stratacat-agent stage-file...")
        results["agent_staging"] = verify_agent_staging(agent_bin, tmp)
        print("  PASS:", results["agent_staging"])

        print("[3/4] Launching packaged Stratacat headlessly for browser, VPN kill-switch, geo-spoof, FileGuard, and Agent tests...")
        mport = free_port()
        prof = tmp / "profile"
        prof.mkdir(parents=True)
        (prof / "user.js").write_text(
            f"""
user_pref("marionette.port", {mport});
user_pref("marionette.enabled", true);
user_pref("stratacat.agent.enabled", true);
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("datareporting.policy.firstRunURL", "");
user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);
user_pref("browser.aboutwelcome.enabled", false);
""",
            encoding="utf-8",
        )
        env = os.environ.copy()
        if os.name == "nt":
            local_app = tmp / "LocalAppData"
            local_app.mkdir(parents=True)
            env["LOCALAPPDATA"] = str(local_app)
            env["APPDATA"] = str(tmp / "AppData")
            (tmp / "AppData").mkdir(parents=True)
        else:
            if platform.system() == "Darwin":
                # Exercise macOS's real default (/private/tmp/bb-<uid>) so AF_UNIX path length
                # and BSD stat /private/tmp verification are tested end-to-end.
                env.pop("XDG_RUNTIME_DIR", None)
            else:
                rt = tmp / "runtime"
                rt.mkdir(parents=True)
                os.chmod(rt, 0o700)
                env["XDG_RUNTIME_DIR"] = str(rt)
            env["XDG_CACHE_HOME"] = str(tmp / "cache")
            (tmp / "cache").mkdir(parents=True)
            env["HOME"] = str(tmp / "home")
            (tmp / "home").mkdir(parents=True)
        env["MOZ_HEADLESS_WIDTH"] = "1280"
        env["MOZ_HEADLESS_HEIGHT"] = "800"
        env["MOZ_LEGACY_PROFILES"] = "1"

        browser_log_path = tmp / "stratacat-browser.log"
        browser_log_fh = open(browser_log_path, "wb")
        proc = subprocess.Popen(
            [str(browser_bin), "--headless", "--no-remote", "--marionette", "-remote-allow-system-access", "--profile", str(prof)],
            env=env,
            stdout=browser_log_fh,
            stderr=subprocess.STDOUT,
        )
        mc = None
        try:
            deadline = time.time() + 45
            while time.time() < deadline:
                if proc.poll() is not None:
                    browser_log_fh.flush()
                    tail = browser_log_path.read_text(encoding="utf-8", errors="replace")[-4000:]
                    raise RuntimeError(f"Stratacat exited early rc={proc.returncode}:\n{tail}")
                try:
                    mc = Marionette(mport)
                    break
                except OSError:
                    time.sleep(0.3)
            if mc is None:
                browser_log_fh.flush()
                tail = browser_log_path.read_text(encoding="utf-8", errors="replace")[-4000:]
                raise RuntimeError(f"Timed out connecting to Marionette on packaged Stratacat:\n{tail}")

            mc.cmd("WebDriver:NewSession", {"capabilities": {}})

            browser_check = mc.chrome_async(
                """
                const [httpPort, resolve] = arguments;
                (async () => {
                  const { BrandBrowserGlue } = ChromeUtils.importESModule("resource:///modules/brandbrowser/BrandBrowserGlue.sys.mjs");
                  const { BrandCatalog } = ChromeUtils.importESModule("resource:///modules/brandbrowser/BrandCatalog.sys.mjs");
                  const { BrandFileGuard } = ChromeUtils.importESModule("resource:///modules/brandbrowser/BrandFileGuard.sys.mjs");
                  const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");

                  const controller = await BrandBrowserGlue.onWindowDelayedStartup(window);
                  const out = {
                    appName: Services.appinfo.name,
                    version: Services.appinfo.version,
                    os: Services.appinfo.OS,
                    abi: Services.appinfo.XPCOMABI,
                  };

                  // Wait for bundled extensions and Stratacat theme to finish first-run sideloading
                  let theme, ublock, localcdn;
                  const addonDl = Date.now() + 15000;
                  while (Date.now() < addonDl) {
                    theme = await AddonManager.getAddonByID("stratacat@cyberfracture.com");
                    ublock = await AddonManager.getAddonByID("uBlock0@raymondhill.net");
                    localcdn = await AddonManager.getAddonByID("{b86e4813-687a-43e6-ab65-0bde4ab75758}");
                    if (theme?.isActive && ublock?.isActive && localcdn?.isActive) {
                      break;
                    }
                    await new Promise(r => setTimeout(r, 250));
                  }
                  out.addons = {
                    theme: Boolean(theme && theme.isActive),
                    ublock: Boolean(ublock && ublock.isActive),
                    localcdn: Boolean(localcdn && localcdn.isActive),
                  };

                  // Create Direct + WireGuard Fail-Closed Brands
                  const direct = await BrandCatalog.createBrand({
                    name: "Direct Native",
                    accent: "#7c3aed",
                    agentAllowed: true,
                    allowedOrigins: [`http://127.0.0.1:${httpPort}`],
                  });
                  const vpn = await BrandCatalog.createBrand({
                    name: "VPN Native",
                    accent: "#10b981",
                  });
                  await BrandCatalog.setBrandPrivacy(direct.uuid, { geoEnabled: false, geoSpoofEnabled: false });
                  await BrandCatalog.setBrandPrivacy(vpn.uuid, {
                    geoEnabled: false,
                    geoUseNetwork: false,
                    geoSpoofEnabled: true,
                    geoSpoofLatitude: 35.6762,
                    geoSpoofLongitude: 139.6503,
                    geoSpoofAccuracy: 25,
                  });

                  // Open local geo probes BEFORE enabling VPN route so localhost probe loads cleanly
                  async function openTab(brand, url) {
                    await controller.refreshBrands();
                    controller.switchBrand(brand.uuid);
                    const tab = gBrowser.addTab(url, {
                      userContextId: brand.userContextId,
                      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
                    });
                    gBrowser.selectedTab = tab;
                    const dl = Date.now() + 10000;
                    while (Date.now() < dl) {
                      if (!tab.hasAttribute("busy") && (tab.linkedBrowser?.currentURI?.spec || "").includes(url)) break;
                      await new Promise(r => setTimeout(r, 100));
                    }
                    await new Promise(r => setTimeout(r, 300));
                    return tab;
                  }

                  const directTab = await openTab(direct, `http://127.0.0.1:${httpPort}/geo-direct`);
                  const vpnTab = await openTab(vpn, `http://127.0.0.1:${httpPort}/geo-vpn`);
                  Services.perms.addFromPrincipal(directTab.linkedBrowser.contentPrincipal, "geo", Services.perms.ALLOW_ACTION);
                  Services.perms.addFromPrincipal(vpnTab.linkedBrowser.contentPrincipal, "geo", Services.perms.ALLOW_ACTION);

                  // Now bind fail-closed WireGuard route on VPN Brand
                  await BrandCatalog.updateBrand(vpn.uuid, { route: { type: "wireguard", failClosed: true } });
                  await new Promise(r => setTimeout(r, 400));

                  // Run content script in a tab via SpecialPowers/message or browsingContext
                  async function evalInTab(tab, fnSrc) {
                    const actor = tab.linkedBrowser.browsingContext.currentWindowGlobal;
                    // Use browser's frame script via data URL or Marionette? Simpler: evaluate via contentDocument?
                    // In e10s, load a tiny helper via BrandAgentManager or run on parent? Actually let's check BrandFileGuard + VPN kill switch here,
                    // and test Geo + WebRTC via Marionette content context!
                    return actor ? actor.documentURI?.spec : null;
                  }
                  out.directTabUri = await evalInTab(directTab);
                  out.vpnTabUri = await evalInTab(vpnTab);

                  // Test VPN Kill-Switch block on external URL
                  await controller.refreshBrands();
                  controller.switchBrand(vpn.uuid);
                  const ksTab = gBrowser.addTab("https://example.com/", {
                    userContextId: vpn.userContextId,
                    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
                  });
                  gBrowser.selectedTab = ksTab;
                  await new Promise(r => setTimeout(r, 2500));
                  const ksTitle = ksTab.label || "";
                  const ksDocUri = ksTab.linkedBrowser.browsingContext?.currentWindowGlobal?.documentURI?.spec || "";
                  out.killSwitch = { title: ksTitle, docUri: ksDocUri };

                  // Test FileGuard native directory preparation
                  const dirFile = BrandFileGuard.getDownloadDirForContext(direct.userContextId);
                  out.fileGuardDir = dirFile ? dirFile.path : null;

                  // Switch back to vpnTab for content-context Geo & WebRTC probes
                  gBrowser.selectedTab = vpnTab;
                  out.directUuid = direct.uuid;
                  out.vpnUuid = vpn.uuid;
                  out.directUci = direct.userContextId;
                  out.vpnUci = vpn.userContextId;
                  resolve(out);
                })().catch(e => resolve({ error: String(e) + "\\n" + (e.stack || "") }));
                """,
                [http_port],
                timeout_ms=45000,
            )
            print("  Browser core check:", json.dumps(browser_check, indent=2))
            assert "error" not in browser_check, f"Browser check error: {browser_check}"
            assert browser_check["appName"] == "Stratacat"
            assert browser_check["addons"]["theme"], "Stratacat theme not active"
            assert browser_check["addons"]["ublock"], "uBlock Origin not active"
            assert browser_check["addons"]["localcdn"], "LocalCDN not active"
            assert "about:neterror" in browser_check["killSwitch"]["docUri"] or "VPN" in browser_check["killSwitch"]["title"], (
                f"VPN kill switch did not block https://example.com/: {browser_check['killSwitch']}"
            )
            if os.name == "nt":
                assert "\\" in (browser_check["fileGuardDir"] or ""), f"FileGuard did not return Win32 native backslash path: {browser_check['fileGuardDir']}"

            # Content-context check on VPN tab: Geo Spoofing + WebRTC hard block!
            mc.cmd("Marionette:SetContext", {"value": "content"})
            handles = mc.cmd("WebDriver:GetWindowHandles")
            vpn_handle = None
            direct_handle = None
            for h in handles:
                mc.cmd("WebDriver:SwitchToWindow", {"handle": h})
                u = mc.cmd("WebDriver:GetCurrentURL")["value"]
                if u.endswith("/geo-vpn"):
                    vpn_handle = h
                elif u.endswith("/geo-direct"):
                    direct_handle = h
            assert vpn_handle and direct_handle, f"Could not locate geo probe handles: {handles}"
            mc.cmd("WebDriver:SwitchToWindow", {"handle": vpn_handle})
            vpn_content = mc.cmd(
                "WebDriver:ExecuteAsyncScript",
                {
                    "script": """
                    const resolve = arguments[0];
                    (async () => {
                      let webrtcError = null;
                      try {
                        new RTCPeerConnection();
                      } catch (e) {
                        webrtcError = e.name + ": " + e.message;
                      }
                      const pos = await new Promise(r => {
                        navigator.geolocation.getCurrentPosition(
                          p => r({ latitude: p.coords.latitude, longitude: p.coords.longitude, accuracy: p.coords.accuracy }),
                          e => r({ code: e.code, message: e.message }),
                          { timeout: 4000 }
                        );
                      });
                      resolve({ webrtcError, pos });
                    })();
                    """,
                    "args": [],
                    "scriptTimeout": 10000,
                },
            )["value"]
            print("  VPN content check (Geo Spoof + WebRTC Block):", vpn_content)
            assert vpn_content["webrtcError"] and "SecurityError" in vpn_content["webrtcError"], f"WebRTC not blocked on VPN: {vpn_content}"
            assert vpn_content["pos"] == {"latitude": 35.6762, "longitude": 139.6503, "accuracy": 25}, f"Geo spoof mismatch: {vpn_content}"

            # Now test live Background AI Agent end-to-end against this running browser!
            print("[4/4] Verifying native stratacat-agent discover -> session -> open -> extract -> stop...")
            disc = subprocess.run([str(agent_bin), "discover", "--json"], capture_output=True, text=True, env=env, timeout=15)
            assert disc.returncode == 0, f"agent discover failed: {disc.stdout} {disc.stderr}"
            discovered = json.loads(disc.stdout)
            assert len(discovered) >= 1, f"No live Stratacat agent endpoint discovered: {discovered}"
            print("  Discovered endpoint:", discovered[0])

            sess = subprocess.run(
                [str(agent_bin), "session", "start", "Direct Native", "--json"],
                capture_output=True,
                text=True,
                env=env,
                timeout=15,
            )
            assert sess.returncode == 0, f"agent session start failed: {sess.stdout} {sess.stderr}"

            opened = subprocess.run(
                [str(agent_bin), "open", f"http://127.0.0.1:{http_port}/agent", "--json"],
                capture_output=True,
                text=True,
                env=env,
                timeout=20,
            )
            assert opened.returncode == 0, f"agent open failed: {opened.stdout} {opened.stderr}"
            tab_id = json.loads(opened.stdout)["tab_id"]

            waited = subprocess.run(
                [str(agent_bin), "wait", "--tab", str(tab_id), "--text", "Hello From Stratacat Agent", "--timeout-ms", "10000", "--json"],
                capture_output=True,
                text=True,
                env=env,
                timeout=20,
            )
            assert waited.returncode == 0, f"agent wait failed: {waited.stdout} {waited.stderr}"

            extracted = subprocess.run(
                [str(agent_bin), "extract", "--tab", str(tab_id), "--mode", "text", "--json"],
                capture_output=True,
                text=True,
                env=env,
                timeout=20,
            )
            assert extracted.returncode == 0, f"agent extract failed: {extracted.stdout} {extracted.stderr}"
            ext_data = json.loads(extracted.stdout)
            assert "Hello From Stratacat Agent" in json.dumps(ext_data), f"Unexpected extract payload: {ext_data}"

            stopped = subprocess.run([str(agent_bin), "session", "stop", "--json"], capture_output=True, text=True, env=env, timeout=15)
            assert stopped.returncode == 0, f"agent session stop failed: {stopped.stdout} {stopped.stderr}"

            results["browser"] = browser_check
            results["vpn_content"] = vpn_content
            results["agent_e2e"] = {"discovered": discovered[0], "tab_id": tab_id, "extracted_ok": True}
            results["status"] = "PASS"
            print("=== ALL NATIVE OS RUNTIME CHECKS PASSED ===")
        except Exception:
            try:
                browser_log_fh.flush()
                tail = browser_log_path.read_text(encoding="utf-8", errors="replace")[-4000:]
                print(f"=== Stratacat browser log tail (poll={proc.poll()}) ===\n{tail}", file=sys.stderr)
            except Exception:
                pass
            raise
        finally:
            if mc:
                try:
                    mc.cmd("Marionette:Quit", {"flags": ["eForceQuit"]})
                except Exception:
                    pass
                mc.close()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
            browser_log_fh.close()
    finally:
        server.shutdown()
        if report_path:
            report_path.parent.mkdir(parents=True, exist_ok=True)
            report_path.write_text(json.dumps(results, indent=2), encoding="utf-8")
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
