import { Subprocess } from "resource://gre/modules/Subprocess.sys.mjs";
import {
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
} from "resource://gre/modules/Timer.sys.mjs";
import { resolveRoutePolicy } from "resource:///modules/brandbrowser/core/BrandRoutePolicy.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";

const proxyService =
  Services.pps ??
  Cc["@mozilla.org/network/protocol-proxy-service;1"].getService(
    Ci.nsIProtocolProxyService,
  );
const DNS_AT_PROXY = Ci.nsIProxyInfo.TRANSPARENT_PROXY_RESOLVES_HOST;
const LINK_CHANGE = "network:link-status-changed";
const tunnels = new Map();
let bridge;
let child;

// The Unix bridge handles SIGTERM by tearing down its child tunnels. Watch
// Gecko's stdin pipe so that cleanup also runs if the parent process crashes.
// The executable and every argument are passed as separate positional values.
const watchParent = `
  exec 3<&0
  "$@" </dev/null &
  bridge_pid=$!
  (read -r ignored <&3; kill -TERM "$bridge_pid" 2>/dev/null) &
  watcher_pid=$!
  trap 'kill -TERM "$bridge_pid" 2>/dev/null' TERM INT
  wait "$bridge_pid"
  result=$?
  if kill -0 "$bridge_pid" 2>/dev/null; then wait "$bridge_pid"; fi
  kill "$watcher_pid" 2>/dev/null
  wait "$watcher_pid" 2>/dev/null
  exit "$result"
`;

function greBinaryFile(leafName) {
  const binary = Services.dirsvc.get("GreBinD", Ci.nsIFile).clone();
  binary.append(leafName);
  return binary;
}

function resolveBridgeBinary() {
  const windows = Services.appinfo.OS === "WINNT";
  const primary = greBinaryFile(
    windows ? "stratacat-vpn-bridge.exe" : "stratacat-vpn-bridge",
  );
  if (primary.exists()) {
    return primary;
  }
  const legacy = greBinaryFile(
    windows ? "brandbrowser-vpn-bridge.exe" : "brandbrowser-vpn-bridge",
  );
  return legacy.exists() ? legacy : primary;
}

function portOf(endpoint) {
  const match = /^127\.0\.0\.1:(\d+)$/.exec(endpoint);
  const port = Number(match?.[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid VPN bridge endpoint");
  }
  return port;
}

// The bridge prints one control address, then may keep logging until exit.
export async function readBridgePort(stdout) {
  let output = "";
  while (!output.includes("\n")) {
    const chunk = await stdout.readString();
    if (!chunk || output.length >= 128) {
      throw new Error("Missing VPN bridge control address");
    }
    output += chunk;
  }
  const line = output.slice(0, output.indexOf("\n")).trim();
  const port = portOf(line.replace(/^control address: /, ""));
  (async () => {
    while (await stdout.readString()) {
      // Consume logs without retaining them or blocking the control API.
    }
  })().catch(() => {}); // Process shutdown can close the pipe during a read.
  return port;
}

async function launchBridge() {
  const token =
    Services.uuid.generateUUID().toString() +
    Services.uuid.generateUUID().toString();
  const binary = resolveBridgeBinary();
  const args = [
    "serve-control",
    "-addr",
    "127.0.0.1:0",
    "-workdir",
    PathUtils.join(PathUtils.profileDir, "vpn-bridge"),
  ];
  const unix = Services.appinfo.OS !== "WINNT";
  const proc = await Subprocess.call({
    command: unix ? "/bin/sh" : binary.path,
    arguments: unix
      ? ["-c", watchParent, "stratacat-vpn-bridge", binary.path, ...args]
      : args,
    environmentAppend: true,
    environment: {
      STRATACAT_VPN_BRIDGE_TOKEN: token,
      BRANDBROWSER_VPN_BRIDGE_TOKEN: token,
    },
  });
  child = proc;
  proc.wait().then(() => {
    if (child !== proc) {
      return;
    }
    child = bridge = null;
    for (const entry of tunnels.values()) {
      entry.status = "blocked";
      entry.proxy = null;
      entry.started = false;
    }
    BrandCatalog.notifyListeners("status");
  });
  const timeout = setTimeout(() => proc.kill(), 10000);
  try {
    const port = await readBridgePort(proc.stdout);
    return { base: "http://127.0.0.1:" + port, token };
  } catch (error) {
    await proc.kill();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function request(path, method, body, { allowMissing = false } = {}) {
  bridge ??= launchBridge().catch((error) => {
    bridge = null;
    throw error;
  });
  const { base, token } = await bridge;
  const response = await fetch(base + path, {
    method,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  if (allowMissing && response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error("Bridge request failed (" + response.status + ")");
  }
  return response.json();
}

const isTunnel = (route) => ["wireguard", "openvpn"].includes(route?.type);
const routeKey = (route) => JSON.stringify([route.type, route.configId]);

function publish(entry, state) {
  if (
    state.id !== entry.bridgeId ||
    state.state !== "running" ||
    !state.username ||
    !state.password
  ) {
    throw new Error("Tunnel is unavailable");
  }
  entry.proxy = {
    type: "socks",
    host: "127.0.0.1",
    port: portOf(state.endpoint),
    username: state.username,
    password: state.password,
  };
  entry.status = "connected";
}

function proxyInfo(proxy, uuid) {
  if (
    !proxy?.host ||
    !Number.isInteger(proxy.port) ||
    proxy.port < 1 ||
    proxy.port > 65535
  ) {
    throw new Error("Missing route endpoint");
  }
  return proxyService.newProxyInfoWithAuth(
    proxy.type === "socks5" ? "socks" : proxy.type,
    proxy.host,
    proxy.port,
    proxy.username ?? "",
    proxy.password ?? "",
    "",
    uuid,
    DNS_AT_PROXY,
    0,
    null,
  );
}

export const BrandTunnelManager = {
  QueryInterface: ChromeUtils.generateQI([
    "nsIProtocolProxyChannelFilter",
    "nsIObserver",
  ]),
  _registered: false,
  _ready: false,
  _queue: Promise.resolve(),

  registerFilter() {
    if (this._registered) {
      return;
    }
    proxyService.registerChannelFilter(this, 0x7fffffff);
    Services.obs.addObserver(this, LINK_CHANGE);
    this._registered = true;
  },

  async init() {
    this.registerFilter();
    try {
      await BrandCatalog.init();
      this._catalogUnavailable = false;
    } catch (error) {
      this._catalogUnavailable = true;
      throw error;
    }
    if (this._ready) {
      return;
    }
    this._ready = true;
    this._unsubscribe = BrandCatalog.subscribe((topic) => {
      if (topic === "brands") {
        this._sync().catch(console.error);
      }
    });
    this._unregisterStatus = BrandCatalog.registerStatusProvider((uuid) => ({
      vpn: this.getTunnelStatus(uuid),
    }));
    this._timer = setInterval(
      () => this._sync(true).catch(console.error),
      10000,
    );
    await this._sync();
  },

  _run(operation) {
    const result = this._queue.then(operation);
    this._queue = result.catch(() => {});
    return result;
  },

  _sync(poll = false) {
    return this._run(async () => {
      const brands = BrandCatalog.getCachedBrands();
      for (const [uuid, entry] of tunnels) {
        const brand = BrandCatalog.getCachedBrand(uuid);
        if (
          !isTunnel(brand?.route) ||
          BrandCatalog.isDeletionPendingCached(uuid) ||
          routeKey(brand.route) !== entry.key
        ) {
          await this._stop(uuid);
        }
      }
      for (const brand of brands) {
        const { uuid, route } = brand;
        if (!isTunnel(route) || BrandCatalog.isDeletionPendingCached(uuid)) {
          continue;
        }
        let entry = tunnels.get(uuid);
        if (entry && !poll) {
          continue;
        }
        try {
          if (!entry || !entry.started) {
            entry ??= {
              uuid,
              bridgeId: Services.uuid.generateUUID().toString().slice(1, -1),
              key: routeKey(route),
              status: "pending",
              started: false,
              proxy: null,
            };
            tunnels.set(uuid, entry);
            if (!/^[a-f0-9]{64}$/.test(route.configId)) {
              throw new Error("Missing tunnel config");
            }
            const extension = route.type === "wireguard" ? ".conf" : ".ovpn";
            const config = await IOUtils.readUTF8(
              PathUtils.join(
                PathUtils.profileDir,
                "routes",
                route.configId + extension,
              ),
            );
            // A timed-out POST may already have created the tunnel.
            const existing = await request(
              "/tunnels/" + entry.bridgeId,
              "GET",
              undefined,
              { allowMissing: true },
            );
            const state =
              existing ??
              (await request("/tunnels", "POST", {
                id: entry.bridgeId,
                type: route.type,
                config,
              }));
            entry.started = true;
            publish(entry, state);
          } else {
            const path = "/tunnels/" + entry.bridgeId;
            const state = await request(path, "GET");
            publish(
              entry,
              ["stopped", "failed", "error"].includes(state.state)
                ? await request(path + "/start", "POST")
                : state,
            );
          }
        } catch {
          entry.status = "blocked";
          entry.proxy = null;
        }
      }
      BrandCatalog.notifyListeners("status");
    });
  },

  async _stop(uuid) {
    const entry = tunnels.get(uuid);
    if (!entry) {
      return;
    }
    entry.status = "blocked";
    entry.proxy = null;
    try {
      if (child) {
        await request(
          "/tunnels/" + entry.bridgeId + "/stop",
          "POST",
          undefined,
          { allowMissing: true },
        );
      }
    } catch (ex) {
      console.error("BrandTunnelManager: tunnel stop failed", ex);
    } finally {
      tunnels.delete(uuid);
    }
  },

  stopTunnel(uuid) {
    return this._run(() => this._stop(uuid));
  },

  getTunnelStatus(uuid) {
    const route = BrandCatalog.getCachedBrand(uuid)?.route;
    if (!route || route.type === "direct") {
      return null;
    }
    if (!isTunnel(route)) {
      return resolveRoutePolicy(route).action === "proxy"
        ? "connected"
        : "blocked";
    }
    const entry = tunnels.get(uuid);
    return entry?.key === routeKey(route) ? entry.status : "pending";
  },

  applyFilter(channel, previous, callback) {
    let result;
    try {
      const id = channel?.loadInfo?.originAttributes?.userContextId ||
        channel?.loadInfo?.triggeringPrincipal?.originAttributes?.userContextId;
      result = this._filterForContext(id, previous);
    } catch {
      // Cancel first. A non-DIRECT terminal proxy also protects consumers that
      // use the filter result separately from the canceled channel.
      try {
        channel?.cancel(Cr.NS_ERROR_PROXY_CONNECTION_REFUSED);
      } catch (ex) {}
      result = proxyInfo(
        { type: "socks", host: "127.0.0.1", port: 1 },
        "blocked",
      );
    }
    callback.onProxyFilterResult(result);
  },

  _filterForContext(id, previous) {
    if (!id) {
      return previous;
    }
    if (BrandCatalog.isDeletionPendingCached(id)) {
      throw new Error("Retired profile");
    }
    if (!this._ready) {
      if (this._catalogUnavailable && BrandCatalog.canUseNativeRouteDuringRecovery(id)) {
        return previous;
      }
      throw new Error("Profile unavailable");
    }
    const brand = BrandCatalog.getCachedBrandByContextId(id);
    const route = brand?.route;
    const entry = tunnels.get(brand?.uuid);
    const status = isTunnel(route)
      ? this.getTunnelStatus(brand.uuid)
      : route?.status;
    const policy = resolveRoutePolicy(route ? { ...route, status } : null, {
      mandatory: route
        ? (route.mandatory ?? route.failClosed ?? true)
        : undefined,
    });
    switch (policy.action) {
      case "direct":
        return previous;
      case "proxy":
        return proxyInfo(policy.proxy, brand.uuid);
      case "tunnel":
        return proxyInfo(entry?.proxy, brand.uuid);
      default:
        throw new Error("Blocked route");
    }
  },

  observe() {
    for (const entry of tunnels.values()) {
      entry.status = "pending";
      entry.proxy = null;
    }
    Services.obs.notifyObservers(null, "net:cancel-all-connections");
    Services.obs.notifyObservers(null, "net:prune-all-connections");
    if (this._ready) {
      this._sync(true).catch(console.error);
    }
  },

  async shutdown() {
    if (!this._registered) {
      return;
    }
    this._ready = false;
    clearInterval(this._timer);
    this._unsubscribe?.();
    this._unregisterStatus?.();
    await this._queue;
    if (child) {
      await child.kill(20000);
    }
    tunnels.clear();
    proxyService.unregisterChannelFilter(this);
    Services.obs.removeObserver(this, LINK_CHANGE);
    this._registered = false;
  },
};
