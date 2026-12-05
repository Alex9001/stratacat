"use strict";

const FIXTURE_URL =
  "https://example.com/browser/browser/components/brandbrowser/tests/browser/agent_fixture.html";

function findRefByName(node, namePattern) {
  if (!node) {
    return null;
  }
  const label = String(node.name ?? node.label ?? node.text ?? "");
  if (node.ref && namePattern.test(label)) {
    return node.ref;
  }
  for (const child of node.children ?? []) {
    const found = findRefByName(child, namePattern);
    if (found) {
      return found;
    }
  }
  return null;
}

add_task(async function test_agent_background_isolation_input_upload_popup_and_takeover() {
  const catalog = brandService("BrandCatalog");
  const manager = brandService("BrandAgentManager");
  const unloader = brandService("BrandTabUnloader");

  const brand = await testBrand("Agent Studio Brand");
  const uploadDir = PathUtils.join(PathUtils.tempDir, `bb-agent-upload-${Date.now()}`);
  const outsideDir = PathUtils.join(PathUtils.tempDir, `bb-agent-outside-${Date.now()}`);
  await IOUtils.makeDirectory(uploadDir, { ignoreExisting: true });
  await IOUtils.makeDirectory(outsideDir, { ignoreExisting: true });
  const avatarPath = PathUtils.join(uploadDir, "avatar.txt");
  const secretPath = PathUtils.join(outsideDir, "secret.txt");
  await IOUtils.writeUTF8(avatarPath, "avatar-bytes-v2-verified");
  await IOUtils.writeUTF8(secretPath, "do-not-leak");

  registerCleanupFunction(async () => {
    await manager.stopAll?.().catch(() => {});
    await IOUtils.remove(uploadDir, { recursive: true, ignoreAbsent: true });
    await IOUtils.remove(outsideDir, { recursive: true, ignoreAbsent: true });
  });

  await catalog.setBrandFileLocations(brand.uuid, { uploadDir });
  await catalog.setBrandAgentPolicy(brand.uuid, {
    agentAllowed: true,
    allowedOrigins: ["https://example.com", "https://example.org"],
  });

  // Switch the human into the SAME Brand and focus #human-input on the SAME origin!
  await switchToBrand(brand);
  const humanTab = brandTab(brand, FIXTURE_URL);
  gBrowser.selectedTab = humanTab;
  await BrowserTestUtils.browserLoaded(humanTab.linkedBrowser, false, FIXTURE_URL);

  await SpecialPowers.spawn(humanTab.linkedBrowser, [], async () => {
    const input = content.document.getElementById("human-input");
    input.focus();
    input.setSelectionRange(0, input.value.length);
  });

  const humanPid = humanTab.linkedBrowser.frameLoader.remoteTab.osPid;
  ok(humanPid > 0, `Human tab has live content PID (${humanPid})`);

  // Start an agent session for the SAME Brand.
  const session = await manager.dispatch("session.start", {
    brand: brand.uuid,
    client_name: "mochitest-m0",
  });
  ok(session.session_id, "Agent session started");
  ok(session.job_owner_id > 0, "Allocated nonzero job_owner_id");

  // Open an agent tab on the EXACT SAME origin in the background.
  const opened = await manager.dispatch("tab.open", {
    session_id: session.session_id,
    url: FIXTURE_URL,
    viewport: { width: 1280, height: 800 },
  });
  ok(opened.tab_id, "Background agent tab opened");

  // Wait for agent tab + OOP iframe to finish loading.
  const agentTab = Array.from(gBrowser.tabs).find(
    (t) => t.linkedBrowser?.browsingContext?.id === opened.browsing_context_id,
  );
  ok(agentTab, "Found live registered Brand tab for background agent");
  const agentBrowser = agentTab.linkedBrowser;
  await BrowserTestUtils.waitForCondition(
    () =>
      agentBrowser.currentURI?.spec === FIXTURE_URL &&
      !agentBrowser.webProgress?.isLoadingDocument &&
      (agentBrowser.browsingContext?.children?.length ?? 0) >= 1,
    "Agent tab and OOP iframe loaded",
  );
  // Ensure OOP iframe finished loading its document too.
  await BrowserTestUtils.waitForCondition(async () => {
    const snap = await manager.dispatch("page.snapshot", {
      session_id: session.session_id,
      tab_id: opened.tab_id,
    });
    return !!findRefByName(snap.tree, /OOP Rich Editor/i);
  }, "OOP iframe snapshot became ready");

  // Milestone 0 core assertion #1: DISJOINT DOCUMENT PIDs on same-Brand + same-origin!
  const agentPid = agentBrowser.frameLoader.remoteTab.osPid;
  ok(agentPid > 0, `Agent tab has live content PID (${agentPid})`);
  Assert.notEqual(
    agentPid,
    humanPid,
    `Same-Brand same-origin human PID (${humanPid}) and agent PID (${agentPid}) MUST be disjoint`,
  );
  is(gBrowser.selectedTab, humanTab, "Opening agent tab did not switch the human's selected tab");

  // Check BrandTabUnloader protects the agent tab.
  const signals = unloader.collectTabSignals();
  const agentSignal = signals.find((s) => s.tab === agentTab);
  ok(agentSignal && unloader._isProtectedSignal(agentSignal), "BrandTabUnloader protects agent tab");

  // Take snapshot and verify controls across normal DOM, display:contents, and OOP iframe.
  const snap = await manager.dispatch("page.snapshot", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
  });
  const displayNameRef = findRefByName(snap.tree, /Display Name/i);
  const bioEditableRef = findRefByName(snap.tree, /Bio Editor/i);
  const roleSelectRef = findRefByName(snap.tree, /Account Type/i);
  const uploadBtnRef = findRefByName(snap.tree, /Upload Avatar/i);
  const confirmBtnRef = findRefByName(snap.tree, /Trigger Confirm/i);
  const oauthBtnRef = findRefByName(snap.tree, /Connect OAuth/i);
  const saveBtnRef = findRefByName(snap.tree, /Save Profile/i);
  const oopEditableRef = findRefByName(snap.tree, /OOP Rich Editor/i);
  const feedRef = findRefByName(snap.tree, /Activity Feed/i);

  ok(displayNameRef, `Found Display Name ref (${displayNameRef})`);
  ok(bioEditableRef, `Found Bio Editor contenteditable ref (${bioEditableRef})`);
  ok(roleSelectRef, `Found Account Type select ref (${roleSelectRef})`);
  ok(uploadBtnRef, `Found Upload Avatar ref (${uploadBtnRef})`);
  ok(saveBtnRef, `Found Save Profile inside display:contents (${saveBtnRef})`);
  ok(oopEditableRef, `Found OOP iframe rich editor ref (${oopEditableRef})`);
  ok(oopEditableRef.startsWith("@f") && !oopEditableRef.startsWith("@f0"), "OOP ref is frame-qualified");

  // Fill standard input + contenteditable + OOP iframe contenteditable!
  const fillName = await manager.dispatch("input.fill", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    ref: displayNameRef,
    text: "Cyber Brand Studio",
    clear: true,
  });
  is(fillName.outcome, "done", "input.fill succeeded on <input>");

  const fillBio = await manager.dispatch("input.fill", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    ref: bioEditableRef,
    text: "Background rich bio!",
    clear: true,
  });
  is(fillBio.outcome, "done", "input.fill succeeded on contenteditable");

  const fillOop = await manager.dispatch("input.fill", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    ref: oopEditableRef,
    text: "Edited inside OOP iframe",
    clear: true,
  });
  is(fillOop.outcome, "done", "input.fill succeeded inside cross-origin OOP iframe");

  // Select native <select> option semantically without popping any chrome menulist.
  const selRes = await manager.dispatch("input.select_option", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    ref: roleSelectRef,
    value: "brand",
  });
  is(selRes.outcome, "done", "input.select_option succeeded");
  Assert.deepEqual(selRes.selected_values, ["brand"], "Selected 'brand' option");

  // Hover CSS :hover dropdown menu -> click revealed Verify Hover button without moving OS pointer!
  const hoverTriggerRef = findRefByName(snap.tree, /More Options/i);
  ok(hoverTriggerRef, `Found More Options hover trigger (${hoverTriggerRef})`);
  const hoverRes = await manager.dispatch("input.hover", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    ref: hoverTriggerRef,
  });
  is(hoverRes.outcome, "done", "input.hover succeeded");
  const afterHoverSnap = await manager.dispatch("page.snapshot", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
  });
  const hoverActionRef = findRefByName(afterHoverSnap.tree, /Verify Hover/i);
  ok(hoverActionRef, `CSS :hover menu revealed Verify Hover (${hoverActionRef})`);
  const hoverClick = await manager.dispatch("input.click", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    ref: hoverActionRef,
  });
  is(hoverClick.outcome, "done", "Clicked Verify Hover inside CSS :hover menu");

  // Refresh refs after post-hover snapshot before continuing.
  const saveRefNow = findRefByName(afterHoverSnap.tree, /Save Profile/i);
  const uploadRefNow = findRefByName(afterHoverSnap.tree, /Upload Avatar/i);
  const confirmRefNow = findRefByName(afterHoverSnap.tree, /Trigger Confirm/i);
  const oauthRefNow = findRefByName(afterHoverSnap.tree, /Connect OAuth/i);
  const feedRefNow = findRefByName(afterHoverSnap.tree, /Activity Feed/i);

  // Scroll nested feed container.
  if (feedRefNow) {
    const scrollRes = await manager.dispatch("input.scroll", {
      session_id: session.session_id,
      tab_id: opened.tab_id,
      ref: feedRefNow,
      delta_y: 220,
    });
    ok(["done", "not_scrolled"].includes(scrollRes.outcome), `Scroll returned structured outcome (${scrollRes.outcome})`);
  }

  // Click Save Profile (inside display:contents) and verify trusted click + persisted values!
  const clickSave = await manager.dispatch("input.click", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    ref: saveRefNow,
  });
  is(clickSave.outcome, "done", "Clicked Save Profile button");

  // Zero-popup file upload via async React-style button click -> off-DOM <input type="file">!
  await Assert.rejects(
    manager.dispatch("file.stage", {
      session_id: session.session_id,
      path: secretPath,
    }),
    /stage|root|outside|failed|exited/i,
    "Staging file outside brand upload_root is rejected",
  );

  const uploadRes = await manager.dispatch("file.upload", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    ref: uploadRefNow,
    paths: [avatarPath],
  });
  is(uploadRes.outcome, "done", "Async hidden-input file.upload succeeded with zero GTK dialog");

  await BrowserTestUtils.waitForCondition(async () => {
    const ev = await SpecialPowers.spawn(agentBrowser, [], () => content.wrappedJSObject.__events);
    return ev?.uploadedFile?.name === "avatar.txt";
  }, "Uploaded file reached page JS handler");

  // Zero-popup confirm() handled out-of-band on control lane!
  const confirmClickPromise = manager.dispatch("input.click", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    ref: confirmRefNow,
  });
  await BrowserTestUtils.waitForCondition(async () => {
    const st = await manager.dispatch(
      "session.status",
      { session_id: session.session_id },
      { controlLane: true },
    );
    return (st.pending_dialogs?.length ?? 0) > 0;
  }, "Agent confirm() queued without opening modal UI");

  await manager.dispatch(
    "dialog.handle",
    { session_id: session.session_id, tab_id: opened.tab_id, accept: true },
    { controlLane: true },
  );
  await confirmClickPromise;

  // Sized OAuth window.open() opens silently in background and completes postMessage round-trip!
  const oauthClick = await manager.dispatch("input.click", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    ref: oauthRefNow,
  });
  is(oauthClick.outcome, "done", "Clicked Connect OAuth button");

  await BrowserTestUtils.waitForCondition(async () => {
    const ev = await SpecialPowers.spawn(agentBrowser, [], () => content.wrappedJSObject.__events);
    return ev?.oauthMessage === "ok-123";
  }, "Sized OAuth popup opened in background and posted message back to opener");

  // Offscreen screenshot via drawSnapshot (both plain and annotated) while human tab stays active!
  const shot = await manager.dispatch("page.screenshot", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    format: "png",
    annotate: true,
  });
  is(shot.mime_type, "image/png", "Offscreen screenshot returned image/png");
  ok(shot.width > 100 && shot.height > 100, `Offscreen screenshot dimensions (${shot.width}x${shot.height})`);
  ok(shot.data_base64 && shot.data_base64.length > 500, "Offscreen screenshot returned non-empty PNG bytes");

  // Verify ALL agent state persisted AND human tab NEVER lost focus or blurred ONCE!
  const agentState = await SpecialPowers.spawn(agentBrowser, [], () => ({
    nameVal: content.document.getElementById("bio-input").value,
    bioText: content.document.getElementById("bio-editable").textContent,
    roleVal: content.document.getElementById("role-select").value,
    events: content.wrappedJSObject.__events,
    innerWindowId: content.windowGlobalChild.innerWindowId,
    marker: content.wrappedJSObject.__liveMarker,
  }));
  is(agentState.nameVal, "Cyber Brand Studio", "Agent <input> value persisted");
  ok(agentState.bioText.includes("Background rich bio!"), `Agent contenteditable persisted (${agentState.bioText})`);
  is(agentState.roleVal, "brand", "Agent <select> persisted");
  ok(agentState.events.hoverActionClicked, "CSS :hover menu button click triggered");
  ok(agentState.events.saved, "Agent Save Profile click triggered");
  ok(agentState.events.trustedClicks >= 3, `Agent clicks were isTrusted (${agentState.events.trustedClicks})`);
  is(agentState.events.uploadedFile.text, "avatar-bytes-v2-verified", "Uploaded file bytes exact match");
  is(agentState.events.confirmResult, true, "Handled confirm() returned true");
  is(agentState.events.oauthMessage, "ok-123", "OAuth window.opener postMessage preserved");

  const oopText = await SpecialPowers.spawn(agentBrowser.browsingContext.children[0], [], () =>
    content.document.getElementById("oop-editable").textContent,
  );
  ok(oopText.includes("Edited inside OOP iframe"), `OOP iframe rich editor persisted (${oopText})`);

  is(gBrowser.selectedTab, humanTab, "Human tab stayed selected throughout every single agent action");
  const humanState = await SpecialPowers.spawn(humanTab.linkedBrowser, [], () => ({
    activeId: content.document.activeElement?.id,
    blurs: content.wrappedJSObject.__events.humanBlurs,
  }));
  is(humanState.activeId, "human-input", "Human <input> stayed document.activeElement throughout");
  is(humanState.blurs, 0, "Human <input> experienced ZERO blur events during concurrent agent work");

  // Exclusive Live Take Over: zero reload, identical innerWindowId & JS heap marker!
  const tookOver = await manager.takeOverBrandAgent(brand.uuid, opened.tab_id, window);
  ok(tookOver, "takeOverBrandAgent succeeded");
  is(gBrowser.selectedTab, agentTab, "Take Over switched directly to the live agent tab");
  is(agentBrowser.browsingContext.agentJobOwnerId, 0, "Take Over revoked agentJobOwnerId to 0");

  const postTakeOver = await SpecialPowers.spawn(agentBrowser, [], () => ({
    innerWindowId: content.windowGlobalChild.innerWindowId,
    marker: content.wrappedJSObject.__liveMarker,
  }));
  is(postTakeOver.innerWindowId, agentState.innerWindowId, "Live Take Over preserved exact innerWindowId (zero reload!)");
  is(postTakeOver.marker, "preserved-42", "Live Take Over preserved in-memory JS marker");
});
