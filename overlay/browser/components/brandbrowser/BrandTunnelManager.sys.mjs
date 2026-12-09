import { Subprocess } from "resource://gre/modules/Subprocess.sys.mjs";
import {
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
} from "resource://gre/modules/Timer.sys.mjs";
import { resolveRoutePolicy, routeStatus } from "resource:///modules/brandbrowser/core/BrandRoutePolicy.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";

const proxyService =
  Services.pps ??
  Cc["@mozilla.org/network/protocol-proxy-service;1"].getService(
    Ci.nsIProtocolProxyService,
  );
const DNS_AT_PROXY = Ci.nsIProxyInfo.TRANSPARENT_PROXY_RESOLVES_HOST;
const LINK_CHANGE = "network:link-status-changed";
const tunnels = new Map();
const mandatoryRoutes = new Map();
const transitioning = new Set();
const activeRequests = new Map();

function contextId(channel) {
  return channel?.loadInfo?.originAttributes?.userContextId ||
    channel?.loadInfo?.triggeringPrincipal?.originAttributes?.userContextId;
}

function cancelContext(id) {
  const requests = activeRequests.get(id);
  activeRequests.delete(id);
  for (const channel of requests ?? []) {
    try {
      channel.cancel(Cr.NS_ERROR_PROXY_CONNECTION_REFUSED);
    } catch (error) {
      console.error("BrandTunnelManager: failed to cancel HTTP channel", error);
    }
  }
  // Upgraded sockets outlive their HTTP handshake. Gecko registers each
  // open WebSocketChannel for link changes until that socket shuts down.
  try {
    for (const observer of Services.obs.enumerateObservers(LINK_CHANGE)) {
      try {
        if (observer instanceof Ci.nsIWebSocketChannel && contextId(observer) === id) {
          observer.close(Ci.nsIWebSocketChannel.CLOSE_GOING_AWAY, "");
        }
      } catch (error) {
        console.error("BrandTunnelManager: failed to close WebSocket", error);
      }
    }
  } catch (error) {
    console.error("BrandTunnelManager: failed to enumerate WebSockets", error);
  }
}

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
  if (!binary.exists()) {
    throw new PermanentTunnelError("VPN bridge executable is missing");
  }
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
      entry.readinessDeadline = null;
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

class PermanentTunnelError extends Error {}

async function readConfig(route) {
  if (!/^[a-f0-9]{64}$/.test(route.configId)) {
    throw new PermanentTunnelError("Missing tunnel config");
  }
  const extension = route.type === "wireguard" ? ".conf" : ".ovpn";
  const path = PathUtils.join(PathUtils.profileDir, "routes", route.configId + extension);
  const limit = route.type === "wireguard" ? 128 * 1024 : 1024 * 1024;
  const bytes = await IOUtils.read(path, { maxBytes: limit + 1 });
  if (bytes.length > limit) {
    throw new PermanentTunnelError("Tunnel configuration exceeds the size limit");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new PermanentTunnelError("Invalid tunnel configuration encoding");
  }
}

async function request(path, method, body, { allowMissing = false, signal } = {}) {
  bridge ??= launchBridge().catch((error) => {
    bridge = null;
    throw error;
  });
  const { base, token } = await bridge;
  const timeout = AbortSignal.timeout(20000);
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
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (allowMissing && response.status === 404) {
    return null;
  }
  if (response.status === 400 || response.status === 413) {
    const details = await response.json().catch(() => ({}));
    throw new PermanentTunnelError(details.error || "Invalid VPN configuration");
  }
  if (!response.ok) {
    throw new Error("Bridge request failed (" + response.status + ")");
  }
  return response.status === 204 ? null : response.json();
}

const isTunnel = (route) => ["wireguard", "openvpn"].includes(route?.type);
const routeKey = (route) => JSON.stringify([route.type, route.configId]);

function awaitingReadiness(entry) {
  // Include the final poll that observes the deadline expiring.
  return entry?.status === "pending" && entry.readinessDeadline != null;
}

function fenceMandatoryRoutes() {
  // Fence and cancel synchronously, before any queued bridge I/O.
  const next = new Map();
  for (const { userContextId: id, route } of BrandCatalog.getCachedBrands()) {
    const policy = resolveRoutePolicy(route);
    if ((policy.tunneled || policy.proxied) && policy.mandatory) {
      const key = policy.tunneled ? routeKey(route) : JSON.stringify([policy.type, policy.proxy]);
      if (mandatoryRoutes.get(id) !== key) {
        if (policy.tunneled) {
          transitioning.add(id);
        } else {
          transitioning.delete(id);
        }
        cancelContext(id);
      }
      next.set(id, key);
    }
  }
  for (const id of transitioning) {
    if (!next.has(id)) {
      transitioning.delete(id);
    }
  }
  mandatoryRoutes.clear();
  for (const [id, key] of next) {
    mandatoryRoutes.set(id, key);
  }
}

function publish(entry, state) {
  if (state.id === entry.bridgeId && state.permanent) {
    throw new PermanentTunnelError(state.error || "Tunnel prerequisite unavailable");
  }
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
    Services.obs.addObserver(this, "http-on-opening-request");
    Services.obs.addObserver(this, "http-on-stop-request");
    Services.obs.addObserver(this, "http-on-failed-opening-request");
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

  _sync(poll = false, readinessOnly = false) {
    if (!this._ready) {
      return Promise.resolve();
    }
    if (poll && this._poll) {
      this._pollPending ||= !readinessOnly;
      return this._poll;
    }
    if (!poll) {
      this._pollAbort?.abort();
      fenceMandatoryRoutes();
    }
    const controller = poll ? new AbortController() : null;
    if (poll) {
      this._pollAbort = controller;
    }
    const refresh = this._run(() => this._refresh(poll, controller?.signal, readinessOnly))
      .finally(() => this._scheduleReadinessPoll());
    if (!poll) {
      return refresh;
    }
    this._poll = refresh.finally(() => {
      this._poll = this._pollAbort = null;
      if (this._pollPending && this._ready) {
        this._pollPending = false;
        this._sync(true).catch(console.error);
      }
    });
    return this._poll;
  },

  _scheduleReadinessPoll() {
    if (this._ready && this._readinessTimer == null && Array.from(tunnels.values()).some(awaitingReadiness)) {
      this._readinessTimer = setTimeout(() => {
        this._readinessTimer = null;
        this._sync(true, true).catch(console.error);
      }, 350);
    }
  },

  async _refresh(poll, signal, readinessOnly) {
    if (!this._ready || signal?.aborted) {
      return;
    }
    for (const [uuid, entry] of tunnels) {
      const brand = BrandCatalog.getCachedBrand(uuid);
      if (!this._ready || signal?.aborted) {
        return;
      }
      if (!readinessOnly && (
        entry.cleanupPending ||
        !isTunnel(brand?.route) ||
        BrandCatalog.isDeletionPendingCached(uuid) ||
        routeKey(brand.route) !== entry.key
      )) {
        try {
          await this._stop(uuid);
        } catch (error) {
          console.error("BrandTunnelManager: cleanup pending", error);
        }
      }
    }
    for (const brand of BrandCatalog.getCachedBrands()) {
      if (!this._ready || signal?.aborted) {
        return;
      }
      const { uuid, route } = brand;
      if (!isTunnel(route) || BrandCatalog.isDeletionPendingCached(uuid)) {
        continue;
      }
      let entry = tunnels.get(uuid);
      if (entry?.permanentError && entry.key === mandatoryRoutes.get(brand.userContextId)) {
        transitioning.delete(brand.userContextId);
      }
      if (entry?.cleanupPending || entry?.permanentError ||
          (readinessOnly && !awaitingReadiness(entry)) ||
          (entry?.started && !poll && entry.status !== "pending" && !transitioning.has(brand.userContextId))) {
        continue;
      }
      try {
        let state;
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
          const config = await readConfig(route);
          if (!this._ready || signal?.aborted) {
            return;
          }
          // A timed-out POST may already have created the tunnel.
          const existing = await request(
            "/tunnels/" + entry.bridgeId,
            "GET",
            undefined,
            { allowMissing: true, signal },
          );
          if (!this._ready || signal?.aborted) {
            return;
          }
          entry.bridgeRequested = true;
          state =
            existing ??
            (await request("/tunnels", "POST", {
              id: entry.bridgeId,
              type: route.type,
              config,
            }));
          entry.started = true;
        } else {
          const path = "/tunnels/" + entry.bridgeId;
          state = await request(path, "GET", undefined, { signal });
          if (!this._ready || signal?.aborted) {
            return;
          }
          if (!readinessOnly && !state.permanent && ["stopped", "failed", "error"].includes(state.state)) {
            entry.readinessDeadline = null;
            state = await request(path + "/start", "POST");
          }
        }
        if (!this._ready || signal?.aborted) {
          return;
        }
        const current = BrandCatalog.getCachedBrand(uuid);
        if (!isTunnel(current?.route) || routeKey(current.route) !== entry.key ||
            BrandCatalog.isDeletionPendingCached(uuid)) {
          continue;
        }
        if (state.id === entry.bridgeId && state.state === "starting") {
          const now = Date.now();
          entry.readinessDeadline ??= now + 20000;
          entry.status = now >= entry.readinessDeadline ? "blocked" : "pending";
          entry.proxy = null;
        } else {
          entry.readinessDeadline = null;
          publish(entry, state);
        }
      } catch (error) {
        if (signal?.aborted) {
          return;
        }
        if (error instanceof PermanentTunnelError || error.name === "NotFoundError") {
          entry.permanentError = error.message;
          console.error("BrandTunnelManager:", entry.permanentError);
        }
        entry.status = "blocked";
        entry.proxy = null;
      }
      if (mandatoryRoutes.get(brand.userContextId) === entry.key) {
        transitioning.delete(brand.userContextId);
      }
    }
    if (this._ready) {
      BrandCatalog.notifyListeners("status");
    }
  },

  async _stop(uuid) {
    const entry = tunnels.get(uuid);
    if (!entry) {
      return;
    }
    entry.status = "blocked";
    entry.proxy = null;
    entry.cleanupPending = true;
    if (entry.bridgeRequested) {
      await request("/tunnels/" + entry.bridgeId, "DELETE", undefined, { allowMissing: true });
    }
    tunnels.delete(uuid);
  },

  stopTunnel(uuid) {
    this._pollAbort?.abort();
    return this._run(() => this._stop(uuid));
  },

  _policy(brand) {
    const route = brand?.route;
    if (!isTunnel(route)) {
      return resolveRoutePolicy(route);
    }
    const entry = tunnels.get(brand.uuid);
    const status = !transitioning.has(brand.userContextId) && entry?.key === routeKey(route)
      ? entry.status : "pending";
    return resolveRoutePolicy({ ...route, status });
  },

  getTunnelStatus(uuid) {
    const brand = BrandCatalog.getCachedBrand(uuid);
    if (!brand?.route || brand.route.type === "direct") {
      return null;
    }
    if (BrandCatalog.isDeletionPendingCached(uuid)) {
      return "blocked";
    }
    return routeStatus(this._policy(brand));
  },

  applyFilter(channel, previous, callback) {
    let result;
    try {
      const id = contextId(channel);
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
    const entry = tunnels.get(brand?.uuid);
    const policy = this._policy(brand);
    switch (policy.action) {
      case "direct":
        return previous;
      case "proxy":
        return proxyInfo(policy.proxy, brand.uuid);
      case "tunnel":
        // A replacement tunnel gets its own HTTP connection pool.
        return proxyInfo(entry?.proxy, entry.bridgeId);
      default:
        throw new Error("Blocked route");
    }
  },

  observe(subject, topic) {
    if (topic === "http-on-opening-request" || topic === "http-on-stop-request" ||
        topic === "http-on-failed-opening-request") {
      const channel = subject.QueryInterface(Ci.nsIHttpChannel);
      const id = contextId(channel);
      if (!id) {
        return;
      }
      let requests = activeRequests.get(id);
      if (topic === "http-on-opening-request") {
        if (!requests) {
          requests = new Set();
          activeRequests.set(id, requests);
        }
        requests.add(channel);
      } else if (requests) {
        requests.delete(channel);
        if (!requests.size) {
          activeRequests.delete(id);
        }
      }
      return;
    }
    for (const entry of tunnels.values()) {
      if (entry.permanentError || entry.cleanupPending) {
        continue;
      }
      entry.status = "pending";
      entry.proxy = null;
      entry.readinessDeadline = null;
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
    this._pollPending = false;
    this._pollAbort?.abort();
    clearInterval(this._timer);
    clearTimeout(this._readinessTimer);
    this._readinessTimer = null;
    this._unsubscribe?.();
    this._unregisterStatus?.();
    await this._queue;
    if (child) {
      await child.kill(20000);
    }
    tunnels.clear();
    activeRequests.clear();
    transitioning.clear();
    mandatoryRoutes.clear();
    proxyService.unregisterChannelFilter(this);
    Services.obs.removeObserver(this, LINK_CHANGE);
    Services.obs.removeObserver(this, "http-on-opening-request");
    Services.obs.removeObserver(this, "http-on-stop-request");
    Services.obs.removeObserver(this, "http-on-failed-opening-request");
    this._registered = false;
  },
};
