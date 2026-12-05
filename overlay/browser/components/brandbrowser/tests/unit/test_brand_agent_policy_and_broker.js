const { BrandCatalog: catalog, BrandBackendAdapter: backend } = ChromeUtils.importESModule(
  "resource:///modules/brandbrowser/BrandCatalog.sys.mjs"
);
const broker = brandModule("BrandAgentFileBroker");
const manager = brandModule("BrandAgentManager");

add_setup(async function initializeAgent() {
  await manager.init();
  registerCleanupFunction(() => manager.shutdown());
});

add_task(async function policySurvivesReopenAndLegacyRowsDefaultToDisabled() {
  const brand = await backend.saveBrand({ name: "Policy test" });
  const disabled = { agentAllowed: false, allowedOrigins: [] };
  Assert.deepEqual(await catalog.getBrandAgentPolicy(brand.uuid), disabled);
  const updated = await backend.saveBrand({
    agentAllowed: true, allowedOrigins: ["https://one.example", "https://two.example"],
  }, brand.uuid);
  await backend.saveBrand({
    name: "Renamed", agentAllowed: undefined, allowedOrigins: undefined,
  }, brand.uuid);
  await catalog.shutdown();
  await catalog.init();
  Assert.deepEqual(await catalog.getBrandAgentPolicy(brand.uuid), {
    agentAllowed: true, allowedOrigins: updated.allowedOrigins,
  });
  Assert.deepEqual(await backend.setBrandAgentPolicy(brand.uuid, { agentAllowed: false }), {
    agentAllowed: false, allowedOrigins: updated.allowedOrigins,
  });
  Assert.equal((await catalog.items(brand.uuid, "pin")).length, 0);
  await catalog._db.execute("DELETE FROM brand_agent_policy WHERE brand_id = :id", { id: brand.uuid });
  await catalog._refresh();
  Assert.deepEqual(await catalog.getBrandAgentPolicy(brand.uuid), disabled);
  Assert.equal(backend.getBrandStatus(brand.uuid).agent, "idle");
});

add_task(async function sessionsRespectBrandPolicyAndControlLane() {
  const brand = await backend.saveBrand({ name: "Session policy" });
  await Assert.rejects(manager.dispatch("session.start", { brand: brand.uuid }), /does not allow/);
  await catalog.setBrandAgentPolicy(brand.uuid, {
    agentAllowed: true, allowedOrigins: ["https://one.example", "https://two.example"],
  });
  await Assert.rejects(manager.dispatch("session.start", { brand: brand.uuid, allowed_origins: ["*"] }), /exceed/);
  const started = await manager.dispatch("session.start", { brand: brand.uuid, allowed_origins: ["https://one.example"] });
  const params = { session_id: started.session_id };
  const session = manager.sessionForToken(started.session_token);
  Assert.equal(session.userContextId, brand.userContextId);
  Assert.ok(manager.isLeaseCurrent(started.job_owner_id, session.leaseEpoch));
  await Assert.rejects(manager.dispatch("session.start", { brand: brand.uuid }), /already has/);
  Assert.equal(backend.getAgentBrandSnapshot(brand.uuid).agent, "active");
  Assert.equal(backend.pauseBrandAgent(brand.uuid).agent, "paused");
  await Assert.rejects(manager.dispatch("tab.open", { ...params, url: "about:blank" }), /paused/);
  backend.resumeBrandAgent(brand.uuid);
  await Assert.rejects(manager.dispatch("tab.open", { ...params, url: "https://two.example" }), /allowlist/);

  let release;
  session.actionQueue = new Promise(resolve => { release = resolve; });
  let ran = false;
  const queued = manager._withSessionMutation(session.id, false, () => { ran = true; });
  const status = await manager.dispatch("session.status", params);
  Assert.equal(status.brand_uuid, brand.uuid);
  const stopped = manager.dispatch("session.stop", params);
  release();
  await Assert.rejects(queued, /released lease/);
  Assert.deepEqual(await stopped, { ok: true });
  Assert.ok(!ran);
  Assert.equal(manager.sessionForToken(started.session_token), null);
  Assert.equal(backend.getBrandStatus(brand.uuid).agent, "idle");
});

function pickerBag(overrides = {}) {
  const fields = {
    agentJobOwnerId: 1, browsingContextId: 3, innerWindowId: 4,
    principalOrigin: "https://files.example^userContextId=8", mode: Ci.nsIFilePicker.modeOpen,
    ...overrides,
  };
  const bag = Cc["@mozilla.org/hash-property-bag;1"].createInstance(Ci.nsIWritablePropertyBag2);
  bag.QueryInterface(Ci.nsIWritablePropertyBag);
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) {
      continue;
    }
    if (key === "principalOrigin") {
      bag.setPropertyAsACString(key, value);
    } else if (key === "mode") {
      bag.setPropertyAsInt32(key, value);
    } else if (["agentJobOwnerId", "innerWindowId", "browsingContextId", "leaseEpoch"].includes(key)) {
      bag.setPropertyAsUint64(key, value);
    } else if (key === "userContextId") {
      bag.setPropertyAsUint32(key, value);
    } else if (typeof value === "string") {
      bag.setPropertyAsAString(key, value);
    } else {
      bag.setProperty(key, value);
    }
  }
  return bag;
}

add_task(async function nativePickerRequiresOneLiveGrantAndCompleteWindowIdentity() {
  const identity = {
    jobOwnerId: 1, leaseEpoch: 2, browsingContextId: 3, innerWindowId: 4,
    principalOrigin: "https://files.example^userContextId=8", actionId: "chooser",
    paths: [PathUtils.join(PathUtils.profileDir, "staged.txt")],
  };
  const previous = broker._leaseValidator;
  broker.setLeaseValidator((job, epoch) => job === 1 && epoch === 2);
  const pick = overrides => {
    const bag = pickerBag(overrides);
    Services.obs.notifyObservers(bag, "brandbrowser-intercept-filepicker");
    return bag;
  };
  try {
    Assert.ok(!pick({ agentJobOwnerId: 0 }).hasKey("intercepted"));
    Assert.equal(pick().getPropertyAsInt32("result"), 1);
    const uncorrelated = broker.armChooserGrant(identity);
    broker.notePickerOpening({ ...identity, actionId: "different-action" });
    Assert.equal(pick().getPropertyAsInt32("result"), 1);
    Assert.ok(!(await uncorrelated.consumed));
    const grant = broker.armChooserGrant(identity);
    broker.notePickerOpening(identity);
    const accepted = pick();
    Assert.ok(accepted.getPropertyAsBool("intercepted"));
    Assert.equal(accepted.getPropertyAsInt32("result"), 0);
    Assert.equal(accepted.getPropertyAsAString("paths"), identity.paths[0]);
    Assert.ok(await grant.consumed);
    Assert.equal(pick().getPropertyAsInt32("result"), 1);
    const noSuffixGrant = broker.armChooserGrant({ ...identity, userContextId: 8 });
    broker.notePickerOpening(identity);
    const acceptedNoSuffix = pick({ principalOrigin: "https://files.example", userContextId: 8 });
    Assert.equal(acceptedNoSuffix.getPropertyAsInt32("result"), 0);
    Assert.equal(acceptedNoSuffix.getPropertyAsAString("paths"), identity.paths[0]);
    Assert.ok(await noSuffixGrant.consumed);
    for (const overrides of [
      { browsingContextId: 9 }, { innerWindowId: 9 }, { innerWindowId: undefined },
      { principalOrigin: "" }, { principalOrigin: "https://files.example^userContextId=7" },
      { principalOrigin: "https://files.example", userContextId: 7 },
      { leaseEpoch: 3 }, { actionId: "other" }, { mode: Ci.nsIFilePicker.modeGetFolder },
      { mode: Ci.nsIFilePicker.modeSave }, { mode: -1 },
    ]) {
      const pending = broker.armChooserGrant(identity);
      broker.notePickerOpening(identity);
      const cancelled = pick(overrides);
      Assert.equal(cancelled.getPropertyAsInt32("result"), 1);
      Assert.equal(cancelled.getPropertyAsAString("paths"), "");
      Assert.ok(!(await pending.consumed));
    }
    const expires = broker.armChooserGrant({ ...identity, ttlMs: 1 });
    Assert.ok(!(await expires.consumed));
    Assert.equal(pick().getPropertyAsInt32("result"), 1);
    broker.armChooserGrant(identity);
    broker.notePickerOpening(identity);
    broker.setLeaseValidator(() => false);
    Assert.equal(pick().getPropertyAsInt32("result"), 1);
    Assert.throws(() => broker.armChooserGrant({ ...identity, paths: ["/tmp/a\nb"] }), /Incomplete/);
  } finally {
    broker.cancelChooserGrants();
    broker.setLeaseValidator(previous);
  }
});

add_task(async function stagingCleanupOnlyRemovesPrivateSessionCopies() {
  const uploadRoot = await IOUtils.createUniqueDirectory(PathUtils.profileDir, "source-", 0o700);
  const original = PathUtils.join(uploadRoot, "sample.txt");
  await IOUtils.writeUTF8(original, "original");
  const session = { id: "session-a", uploadRoot };
  const stage = await broker.ensureSessionStaging(session);
  const other = await broker.ensureSessionStaging({ ...session, id: "session-b" });
  Assert.notEqual(stage, other);
  Assert.equal(await broker.ensureSessionStaging(session), stage);
  Assert.equal((await IOUtils.stat(stage)).permissions & 0o777, 0o700);
  await broker.cleanupSession(session.id);
  Assert.ok(!(await IOUtils.exists(stage)));
  Assert.ok(await IOUtils.exists(other));
  Assert.equal(await IOUtils.readUTF8(original), "original");
  await broker.cleanupSession("session-b");
});

function connectAgent(path) {
  const { FileUtils } = ChromeUtils.importESModule("resource://gre/modules/FileUtils.sys.mjs");
  const { NdjsonFramer } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs"
  );
  const transport = Cc["@mozilla.org/network/socket-transport-service;1"]
    .getService(Ci.nsISocketTransportService).createUnixDomainTransport(new FileUtils.File(path));
  const input = transport.openInputStream(0, 0, 0).QueryInterface(Ci.nsIAsyncInputStream);
  const output = transport.openOutputStream(0, 0, 0).QueryInterface(Ci.nsIAsyncOutputStream);
  const binary = Cc["@mozilla.org/binaryinputstream;1"].createInstance(Ci.nsIBinaryInputStream);
  binary.setInputStream(input);
  const framer = new NdjsonFramer();
  const frames = [];
  return {
    async send(id, method, params) {
      const bytes = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      let offset = 0;
      while (offset < bytes.length) {
        await new Promise(resolve => output.asyncWait({ onOutputStreamReady: resolve }, 0, 0, Services.tm.mainThread));
        offset += output.write(bytes.slice(offset), bytes.length - offset);
      }
    },
    async read() {
      while (!frames.length) {
        await new Promise(resolve => input.asyncWait({ onInputStreamReady: resolve }, 0, 0, Services.tm.mainThread));
        const length = input.available();
        if (!length) {
          throw new Error("Agent socket closed before replying");
        }
        frames.push(...framer.push(Uint8Array.from(binary.readByteArray(length))));
      }
      return frames.shift();
    },
    close() {
      transport.close(Cr.NS_BINDING_ABORTED);
    },
  };
}

add_task({ skip_if: () => Services.appinfo.OS !== "Linux" }, async function socketAuthControlLaneAndLivePref() {
  const server = brandModule("BrandAgentServer");
  const enabled = "brandbrowser.agent.enabled";
  const runtimeDir = await IOUtils.createUniqueDirectory(PathUtils.tempDir, "bb-test-", 0o700);
  const previousRuntime = Services.env.get("XDG_RUNTIME_DIR");
  const previousEnabled = Services.env.get("BRANDBROWSER_ENABLE_AGENT");
  const clients = [];
  let release;
  try {
    Services.env.set("XDG_RUNTIME_DIR", runtimeDir);
    Services.env.set("BRANDBROWSER_ENABLE_AGENT", "");
    Services.prefs.setBoolPref(enabled, false);
    await server.init();
    Assert.ok(!server.listening);
    Services.prefs.setBoolPref(enabled, true);
    await server._syncPromise;
    Assert.ok(server.listening);
    const discoveryPath = server.discoveryPath;
    const discovery = await IOUtils.readJSON(discoveryPath);
    Assert.equal(discovery.version, 1);
    Assert.equal(discovery.pid, Services.appinfo.processID);
    Assert.equal(discovery.socket_path, server.socketPath);
    Assert.equal((await IOUtils.stat(discoveryPath)).permissions & 0o777, 0o600);
    Assert.equal((await IOUtils.stat(server.socketPath)).permissions & 0o777, 0o600);
    Assert.equal((await IOUtils.stat(PathUtils.parent(server.socketPath))).permissions & 0o777, 0o700);

    const brand = await backend.saveBrand({ name: "Socket brand", agentAllowed: true });
    const client = connectAgent(server.socketPath);
    clients.push(client);
    await client.send(1, "brands.list", {});
    Assert.equal((await client.read()).error.code, -32001);
    await client.send(2, "auth", { token: discovery.auth_token });
    Assert.equal((await client.read()).result.server_version, "1.0");
    await client.send(3, "session.start", { brand: brand.uuid });
    const { session_id, session_token } = (await client.read()).result;
    const scoped = connectAgent(server.socketPath);
    clients.push(scoped);
    await scoped.send(1, "auth", { token: session_token });
    Assert.ok((await scoped.read()).result.ok);
    // A valid session id added to a bootstrap-only request must not authorize it.
    await scoped.send(2, "session.start", { session_id, brand: brand.uuid });
    Assert.equal((await scoped.read()).error.code, -32001);
    await scoped.send(3, "session.status", { session_id: "some-other-session" });
    Assert.equal((await scoped.read()).error.code, -32001);
    const session = manager.sessionForToken(session_token);
    session.actionQueue = new Promise(resolve => { release = resolve; });
    await scoped.send(4, "tab.open", { session_id, url: "about:blank" });
    await scoped.send(5, "session.status", { session_id });
    const reply = await scoped.read();
    Assert.equal(reply.id, 5);
    Assert.equal(reply.result.status, "active");
    backend.pauseBrandAgent(brand.uuid);
    release();
    Assert.equal((await scoped.read()).error.data.agent_code, "session_paused");
    Services.prefs.setBoolPref(enabled, false);
    await server._syncPromise;
    Assert.ok(!server.listening);
    Assert.ok(!(await IOUtils.exists(discoveryPath)));
    Assert.ok(!(await IOUtils.exists(discovery.socket_path)));
    Assert.equal(manager.sessionForToken(session_token), null);
  } finally {
    release?.();
    clients.forEach(client => client.close());
    await server.shutdown();
    Services.prefs.clearUserPref(enabled);
    Services.env.set("XDG_RUNTIME_DIR", previousRuntime);
    Services.env.set("BRANDBROWSER_ENABLE_AGENT", previousEnabled);
    await IOUtils.remove(runtimeDir, { recursive: true });
  }
});

add_task(async function redirectsAndDialogsAreBoundToTheirLease() {
  const brand = await backend.saveBrand({
    name: "Lease isolation", agentAllowed: true, allowedOrigins: ["https://one.example"],
  });
  const started = await manager.startSession({ brand: brand.uuid });
  const session = manager.sessionForToken(started.session_token);
  const bc = { id: 101, agentJobOwnerId: session.jobOwnerId };
  bc.top = bc;
  const browser = { browsingContext: bc };
  const record = { id: "tab-one", browser };
  session.tabs.set(record.id, record);
  const info = {
    externalContentPolicyType: Ci.nsIContentPolicy.TYPE_DOCUMENT,
    targetBrowsingContext: bc,
    browsingContext: { top: { agentJobOwnerId: 0 } },
  };
  try {
    const unrelated = Services.io.newURI("https://outside.example");
    Assert.equal(manager.shouldLoad(unrelated, null), Ci.nsIContentPolicy.ACCEPT);
    let result;
    manager.asyncOnChannelRedirect({ loadInfo: null }, { URI: unrelated, loadInfo: null }, 0, {
      onRedirectVerifyCallback(code) { result = code; },
    });
    Assert.equal(result, Cr.NS_OK);
    Assert.equal(manager.shouldLoad(Services.io.newURI("https://one.example/path"), info), Ci.nsIContentPolicy.ACCEPT);
    for (const target of ["https://outside.example", "file:///tmp/example", "about:config"]) {
      const uri = Services.io.newURI(target);
      Assert.equal(manager.shouldLoad(uri, info), Ci.nsIContentPolicy.REJECT_REQUEST);
      let cancelled, verified;
      manager.asyncOnChannelRedirect(
        { loadInfo: info, cancel(code) { cancelled = code; } }, { URI: uri, loadInfo: info }, 0,
        { onRedirectVerifyCallback(code) { verified = code; } }
      );
      Assert.equal(cancelled, Cr.NS_ERROR_ABORT);
      Assert.equal(verified, Cr.NS_ERROR_ABORT);
    }
    const dialog = manager.handleIncomingPrompt({ browser, type: "prompt", message: "Enter name" });
    const [pending] = manager.sessionStatus(session.id).pending_dialogs;
    Assert.equal(pending.message, "Enter name");
    Assert.equal(pending.tab_id, record.id);
    const request = { session_id: session.id, tab_id: record.id, dialog_id: dialog.dialog_id, accept: true, prompt_text: "Ada" };
    await Assert.rejects(manager.dispatch("dialog.handle", { ...request, tab_id: "other" }), /No matching/);
    backend.pauseBrandAgent(brand.uuid);
    await Assert.rejects(manager.dispatch("dialog.handle", request), /paused/);
    Assert.equal(manager.sessionStatus(session.id).pending_dialogs.length, 1);
    backend.resumeBrandAgent(brand.uuid);
    await manager.dispatch("dialog.handle", request);
    Assert.equal((await dialog.response).prompt_text, "Ada");
    Assert.equal(manager.sessionStatus(session.id).pending_dialogs.length, 0);
    const unload = manager.handleBeforeUnload({ browser });
    // Human actions and pending prompts are released when policy is revoked.
    await catalog.setBrandAgentPolicy(brand.uuid, { agentAllowed: false });
    Assert.ok(!(await unload.response).accept);
    Assert.ok(!manager.isLeaseCurrent(session.jobOwnerId, session.leaseEpoch));
  } finally {
    await manager._stopSession(session);
  }
});

add_task(async function rejectedPopupClosesAfterTabOpenDispatch() {
  const calls = [];
  const tab = {
    isConnected: true,
    linkedBrowser: {
      browsingContext: { agentJobOwnerId: 99 },
      stop() { calls.push("stop"); },
    },
    ownerGlobal: {
      queueMicrotask: callback => Promise.resolve().then(callback),
      gBrowser: { removeTab(closing) { Assert.equal(closing, tab); calls.push("close"); } },
    },
  };
  manager.registerOpenedPopupTab(tab);
  Assert.deepEqual(calls, ["stop"]);
  await Promise.resolve();
  Assert.deepEqual(calls, ["stop", "close"]);
});

add_task(async function staleSnapshotAndCroppedScreenshotPreservePublishedGeneration() {
  const record = { snapshotGen: 7 };
  const agent = Object.create(manager);
  agent._tab = () => record;
  const session = { jobOwnerId: 5, pendingDialogs: new Map() };
  const context = { agentJobOwnerId: session.jobOwnerId };
  record.browser = { browsingContext: context };
  context.currentWindowGlobal = {
    browsingContext: context,
    drawSnapshot() { throw new Error("A stale crop cannot be drawn"); },
  };
  agent.isWindowAuthorized = global => global === context.currentWindowGlobal;
  const actor = {
    captureSnapshot: () => ({ outcome: "stale_ref" }),
    inspectRef(params, options) {
      Assert.equal(options.snapshotGen, 7);
      return { outcome: "stale_ref" };
    },
  };
  agent._actorForTab = () => actor;
  const ref = "@f0e1";
  Assert.deepEqual(await agent.capturePageSnapshot(session, { scope_ref: ref }), { outcome: "stale_ref" });
  Assert.equal(record.snapshotGen, 7);
  actor.captureSnapshot = () => { throw new Error("Screenshot replaced the snapshot"); };
  Assert.deepEqual(await agent.capturePageScreenshot(session, { ref, annotate: true }), { outcome: "stale_ref" });
  Assert.equal(record.snapshotGen, 7);
});

add_task({ skip_if: () => Services.appinfo.OS !== "Linux" }, async function nativeStagingValidatesAndCopies() {
  const uploadRoot = await IOUtils.createUniqueDirectory(PathUtils.profileDir, "upload-", 0o700);
  const session = { id: "stage-integration", uploadRoot };
  const outside = await IOUtils.createUniqueFile(PathUtils.profileDir, "outside-", 0o600);
  const source = PathUtils.join(uploadRoot, "sample.txt");
  try {
    await IOUtils.writeUTF8(source, "first");
    const first = await broker.stageFile(session, source);
    Assert.equal(first.name, "sample.txt");
    Assert.equal(first.size, 5);
    Assert.equal(first.sha256, await IOUtils.computeHexDigest(source, "sha256"));
    Assert.equal((await IOUtils.stat(first.path)).permissions & 0o777, 0o600);
    await IOUtils.writeUTF8(source, "second");
    const second = await broker.stageFile(session, source);
    Assert.notEqual(first.path, second.path);
    Assert.equal(await IOUtils.readUTF8(first.path), "first");
    Assert.equal(await IOUtils.readUTF8(second.path), "second");
    await Assert.rejects(broker.stageFile(session, outside), /stage-file/);
    await Assert.rejects(broker.stageFile(session, uploadRoot), /stage-file/);
    await broker.cleanupSession(session.id);
    Assert.ok(!(await IOUtils.exists(first.path)));
    Assert.ok(!(await IOUtils.exists(second.path)));
    Assert.equal(await IOUtils.readUTF8(source), "second");
  } finally {
    await broker.cleanupSession(session.id);
    await IOUtils.remove(outside);
    await IOUtils.remove(uploadRoot, { recursive: true });
  }
});
