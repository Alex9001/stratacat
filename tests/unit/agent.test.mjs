import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import * as protocol from "../../overlay/browser/components/brandbrowser/core/BrandAgentProtocol.mjs";

const component = new URL("../../overlay/browser/components/brandbrowser/", import.meta.url);

function loadGeckoModule(name, globals) {
  const url = new URL(name + ".sys.mjs", component);
  const source = readFileSync(url, "utf8")
    .replace(/^import[\s\S]*?from "[^"]+";\n/gm, "")
    .replace(/^export /gm, "");
  return vm.runInNewContext(source + "\n" + name, {
    TextEncoder,
    ChromeUtils: { generateQI: () => () => {} },
    ...globals,
  }, { filename: url.pathname });
}

function serverFixture(platform) {
  const windows = platform === "WINNT";
  const paths = windows ? win32 : posix;
  const profileDir = windows ? "C:\\Users\\test\\profile" : "/Users/test/profile";
  const localAppData = "C:\\Users\\test\\AppData\\Local";
  const calls = [];
  const files = new Map();
  const socket = {
    port: 43123,
    init(...args) { calls.push(["tcp", ...args]); },
    initWithFilename(file, mode, backlog) { calls.push(["unix", file.path, mode, backlog]); },
    asyncListen() {},
    close() { calls.push(["close"]); },
  };
  class File {
    constructor(path) { this.path = path; }
    isDirectory() { return true; }
    isSymlink() { return this.path === "/tmp"; }
  }
  const manager = {
    async init() {},
    async stopAllSessions() {},
  };
  const server = loadGeckoModule("BrandAgentServer", {
    ...protocol,
    crypto: webcrypto,
    console: { info() {}, error() {} },
    BrandAgentManager: manager,
    FileUtils: { File },
    Ci: {},
    Cc: { "@mozilla.org/network/server-socket;1": { createInstance: () => socket } },
    Services: {
      appinfo: { OS: platform, processID: 12345 },
      env: { get: key => key === "LOCALAPPDATA" ? localAppData : "" },
    },
    PathUtils: {
      profileDir,
      join: paths.join,
      filename: paths.basename,
      isAbsolute: paths.isAbsolute,
    },
    IOUtils: {
      async makeDirectory() {},
      async createUniqueFile(dir, prefix) { return paths.join(dir, prefix + "temp"); },
      async writeUTF8(path, data) { files.set(path, data); },
      async move(from, to) { files.set(to, files.get(from)); files.delete(from); },
      async remove(path) { calls.push(["remove", path]); files.delete(path); },
    },
  });
  server._profileHash = () => "12345678abcdef";
  return { server, socket, manager, calls, files, profileDir, localAppData };
}

test("macOS socket layout preserves the byte budget and uses the real temporary directory", () => {
  const options = { uid: 501, profileHash: "abcd1234", pid: 12345 };
  assert.equal(protocol.computeAgentSocketLayout(options).directory, "/tmp/bb-501");
  assert.equal(protocol.computeAgentSocketLayout({ ...options, platform: "Darwin" }).directory,
    "/private/tmp/bb-501");
  const short = protocol.computeAgentSocketLayout({
    ...options, platform: "Darwin", runtimeDir: "/private/var/run/user",
  });
  assert.equal(short.directory, "/private/var/run/user/bb");
  const long = protocol.computeAgentSocketLayout({
    ...options, platform: "Darwin", runtimeDir: "/" + "é".repeat(64),
  });
  assert.equal(long.directory, "/private/tmp/bb-501");
  assert.ok(Buffer.byteLength(long.socketPath) <= 103);
});

test("macOS verifies BSD stat modes and unwinds a partially bound Unix socket", async () => {
  const { server, socket, calls, files } = serverFixture("Darwin");
  const socketPath = "/private/tmp/bb-501/12345678-12345.sock";
  server._readSystemCommand = async (command, args) => {
    if (command === "id") {
      return "501";
    }
    assert.equal(command, "stat");
    assert.deepEqual(Array.from(args.slice(0, 3)), ["-f", "%u:%Mp%Lp", "--"]);
    const modes = new Map([
      ["/private", "0:0755"],
      ["/private/tmp", "0:1777"],
      ["/private/tmp/bb-501", "501:0700"],
      ["/tmp", "0:1755"],
    ]);
    assert.ok(modes.has(args[3]));
    return modes.get(args[3]);
  };
  await assert.rejects(server._verifyDirectory("/tmp", 501, false), /Unsafe agent socket directory/);
  socket.initWithFilename = (file, mode) => {
    assert.equal(file.path, socketPath);
    assert.equal(mode, 0o600);
    files.set(file.path, "");
    throw new Error("bind failed");
  };
  await assert.rejects(server._start(), /bind failed/);
  assert.equal(server.listening, false);
  assert.equal(server.socketPath, null);
  assert.equal(server.authToken, "");
  assert.deepEqual(calls.slice(-2), [["close"], ["remove", socketPath]]);
  assert.equal(files.size, 0);
});

test("Windows publishes IPv4 loopback discovery and removes it even when shutdown fails", async () => {
  const { server, manager, calls, files, profileDir, localAppData } = serverFixture("WINNT");
  server._readSystemCommand = async () => assert.fail("Windows used a POSIX system command");
  await server._start();
  assert.deepEqual(calls, [["tcp", 0, true, -1], [
    "remove", win32.join(localAppData, "bb", ".12345678-12345.json.temp"),
  ]]);
  const discoveryPath = win32.join(localAppData, "bb", "12345678-12345.json");
  assert.equal(server.discoveryPath, discoveryPath);
  assert.equal(server.socketPath, null);
  const record = JSON.parse(files.get(discoveryPath));
  assert.equal(record.version, 1);
  assert.equal(record.transport, "tcp");
  assert.equal(record.endpoint, "127.0.0.1:43123");
  assert.equal(record.socket_path, "");
  assert.equal(record.profile_name, "profile");
  assert.equal(record.profile_dir, profileDir);
  assert.equal(record.pid, 12345);
  assert.equal(record.auth_token, server.authToken);
  assert.match(record.auth_token, /^[0-9a-f]{64}$/u);

  manager.stopAllSessions = async () => { throw new Error("session cleanup failed"); };
  await assert.rejects(server._stop(), /session cleanup failed/);
  assert.deepEqual(calls.slice(-2), [["close"], ["remove", discoveryPath]]);
  assert.equal(server.discoveryPath, null);
  assert.equal(server.authToken, "");
  assert.equal(files.size, 0);
});

test("Windows broker accepts Windows staging directories and resolves executable names", async () => {
  const profileDir = "C:\\Users\\test\\profile";
  const binaryDir = "C:\\Program Files\\Stratacat";
  const installed = new Set(["brandbrowser-agent.exe"]);
  class File {
    constructor(path) { this.path = path; }
    clone() { return new File(this.path); }
    append(name) { this.path = win32.join(this.path, name); }
    exists() { return installed.has(win32.basename(this.path)); }
    isDirectory() { return true; }
    isSymlink() { return false; }
    get permissions() { assert.fail("Windows used POSIX permissions"); }
  }
  const broker = loadGeckoModule("BrandAgentFileBroker", {
    FileUtils: { File },
    Ci: {},
    Services: {
      appinfo: { OS: "WINNT" },
      dirsvc: { get: () => new File(binaryDir) },
      env: { get: () => "" },
      obs: { addObserver() {} },
    },
    PathUtils: { profileDir, join: win32.join, isAbsolute: win32.isAbsolute },
    IOUtils: { async makeDirectory() {}, async getChildren() { return []; } },
  });
  await broker.init();
  assert.equal(broker.agentBinaryFile().path, win32.join(binaryDir, "brandbrowser-agent.exe"));
  installed.add("stratacat-agent.exe");
  assert.equal(broker.agentBinaryFile().path, win32.join(binaryDir, "stratacat-agent.exe"));
  const root = win32.join(broker.stagingRoot, "asset");
  assert.equal(broker._validateStagedPaths([win32.join(root, "file.txt")], root), true);
  assert.equal(broker._validateStagedPaths([root + "-other\\file.txt"], root), false);
  assert.equal(broker._validateStagedPaths(["relative\\file.txt"]), false);
});
