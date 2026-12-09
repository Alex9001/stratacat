export const DEFAULT_UPLOAD_GRACE_MS = 5 * 60 * 1000;

function firstDefined(object, keys) {
  if (!object || typeof object !== "object") {
    return undefined;
  }
  for (const key of keys) {
    if (object[key] !== undefined && object[key] !== null) {
      return object[key];
    }
  }
  return undefined;
}

function truthy(value) {
  if (value === true) {
    return true;
  }
  if (typeof value === "number") {
    return value > 0;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized !== "" && !["false", "0", "no", "off"].includes(normalized);
  }
  return false;
}

function hasFlag(object, keys) {
  return keys.some((key) => truthy(object?.[key]));
}

function isSelectedTab(tab) {
  return hasFlag(tab, ["selected", "isSelected", "active", "isActive"]);
}

function timestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === "string" && value.trim() !== "") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return numeric;
    }
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function idOf(entity) {
  const value = firstDefined(entity, ["id", "tabId", "tab_id", "brandId", "brand_id", "windowId", "window_id"]);
  return value == null ? "" : String(value);
}

function allIdsOf(entity) {
  const ids = [];
  for (const key of ["id", "tabId", "tab_id"]) {
    const value = entity?.[key];
    if (value != null && !ids.includes(String(value))) {
      ids.push(String(value));
    }
  }
  return ids;
}

function brandIdOfTab(tab) {
  const value = firstDefined(tab, ["brandId", "brand_id", "brand"]);
  if (value && typeof value === "object") {
    return idOf(value);
  }
  return value == null ? "" : String(value);
}

function activityTime(entity) {
  return (
    timestamp(firstDefined(entity, [
      "lastActiveAt",
      "last_active_at",
      "lastActivityAt",
      "last_activity_at",
      "lastUsedAt",
      "last_used_at",
      "lastAccessedAt",
      "last_accessed_at",
      "updatedAt",
      "updated_at",
    ])) ?? 0
  );
}

function normalizedUploads(tab) {
  const uploads = [];
  for (const [key, defaults] of [
    ["upload", null],
    ["activeUpload", { active: true }],
    ["chunkedUpload", { chunked: true }],
    ["uploads", null],
    ["activeUploads", { active: true }],
    ["chunkedUploads", { chunked: true }],
  ]) {
    const value = tab?.[key];
    const entries = Array.isArray(value) ? value : [value];
    for (const upload of entries) {
      if (upload && typeof upload === "object") {
        uploads.push(defaults ? { ...defaults, ...upload } : upload);
      } else if (upload === true || (typeof upload === "number" && upload > 0)) {
        uploads.push(defaults ?? { active: true });
      }
    }
  }
  if (hasFlag(tab, ["uploading", "hasActiveUpload", "has_active_upload", "isUploading"])) {
    uploads.push({ active: true });
  }
  if (hasFlag(tab, ["hasChunkedUpload", "has_chunked_upload", "chunkedUploading"])) {
    uploads.push({ chunked: true });
  }
  return uploads;
}

function uploadState(upload) {
  return String(
    firstDefined(upload, ["state", "status", "phase", "type"]) ?? "",
  ).toLowerCase();
}

function uploadIsActive(upload) {
  const state = uploadState(upload);
  return (
    hasFlag(upload, ["active", "running", "inProgress", "in_progress", "uploading"]) ||
    ["active", "running", "uploading", "in-progress", "in_progress", "started", "pending"].includes(state)
  );
}

function uploadIsChunked(upload) {
  const state = uploadState(upload);
  const type = String(upload.type ?? "").toLowerCase();
  return (
    hasFlag(upload, ["chunked", "resumable", "multipart"]) ||
    [state, type].some((label) => label.includes("chunk") || label === "paused" || label === "suspended")
  );
}

function uploadLastActivity(upload, tab) {
  return (
    timestamp(firstDefined(upload, [
      "lastChunkAt",
      "last_chunk_at",
      "lastActivityAt",
      "last_activity_at",
      "updatedAt",
      "updated_at",
      "completedAt",
      "completed_at",
      "createdAt",
      "created_at",
    ])) ??
    timestamp(firstDefined(tab, [
      "lastUploadActivityAt",
      "last_upload_activity_at",
      "uploadUpdatedAt",
      "upload_updated_at",
      "chunkedUploadLastActivityAt",
      "chunked_upload_last_activity_at",
    ]))
  );
}

function uploadProtectionReasons(tab, now, graceMs) {
  const reasons = [];
  for (const upload of normalizedUploads(tab)) {
    if (uploadIsActive(upload)) {
      reasons.push("active-upload");
      continue;
    }
    if (uploadIsChunked(upload)) {
      const lastActivity = uploadLastActivity(upload, tab);
      if (lastActivity === null || now - lastActivity <= graceMs) {
        reasons.push("chunked-upload");
      }
    }
  }
  return [...new Set(reasons)];
}

function nestedFlag(object, outerKeys, innerKeys) {
  for (const outerKey of outerKeys) {
    const nested = object?.[outerKey];
    if (nested && typeof nested === "object") {
      for (const innerKey of innerKeys) {
        if (truthy(nested[innerKey])) {
          return true;
        }
      }
    } else if (truthy(nested)) {
      return true;
    }
  }
  return false;
}

export function getProtectionReasons(tab, context = {}) {
  const now = timestamp(context.now) ?? timestamp(context.currentTime) ?? Date.now();
  const graceMs = Number.isFinite(context.uploadGraceMs)
    ? Math.max(0, context.uploadGraceMs)
    : DEFAULT_UPLOAD_GRACE_MS;
  const reasons = [];

  const selectedTabIds = context.selectedTabIds;
  const isSelectedByContext = allIdsOf(tab).some((id) =>
    typeof selectedTabIds?.has === "function"
      ? selectedTabIds.has(id)
      : Array.isArray(selectedTabIds)
        ? selectedTabIds.map(String).includes(id)
        : false,
  );

  if (isSelectedTab(tab) || isSelectedByContext) {
    reasons.push("selected-tab");
  }

  reasons.push(...uploadProtectionReasons(tab, now, graceMs));

  if (tab?.activeFetch === true) {
    reasons.push("active-fetch");
  }

  if (
    hasFlag(tab, [
      "webrtc",
      "webRTC",
      "hasWebRTC",
      "mediaCapture",
      "activeMediaCapture",
      "capturing",
      "camera",
      "microphone",
      "screenCapture",
    ]) ||
    nestedFlag(tab, ["media", "capture", "webrtc"], ["active", "capturing", "camera", "microphone", "screen"])
  ) {
    reasons.push("webrtc-media-capture");
  }

  if (
    hasFlag(tab, [
      "playingAudio",
      "audioPlaying",
      "audible",
      "mediaPlaying",
      "playing",
      "soundPlaying",
    ]) ||
    nestedFlag(tab, ["media", "audio"], ["playing", "audible"])
  ) {
    reasons.push("playing-audio");
  }

  if (
    hasFlag(tab, ["pictureInPicture", "picture_in_picture", "pip", "isPip"]) ||
    nestedFlag(tab, ["media", "video"], ["pictureInPicture", "pip"])
  ) {
    reasons.push("picture-in-picture");
  }

  if (
    hasFlag(tab, [
      "pendingAuthPrompt",
      "pending_auth_prompt",
      "authPrompt",
      "authPromptPending",
      "pendingAuthentication",
      "authenticationPrompt",
    ]) ||
    nestedFlag(tab, ["prompts", "auth"], ["pending", "open", "visible"])
  ) {
    reasons.push("pending-auth-prompt");
  }

  if (
    hasFlag(tab, [
      "pendingPickerPrompt",
      "pending_picker_prompt",
      "pickerPrompt",
      "filePickerOpen",
      "filePickerPending",
      "pendingFilePicker",
    ]) ||
    nestedFlag(tab, ["picker", "filePicker"], ["pending", "open", "visible"])
  ) {
    reasons.push("pending-picker-prompt");
  }

  if (hasFlag(tab, ["keepAwake", "keep_awake", "keepAlive", "keep_alive"])) {
    reasons.push("keep-awake");
  }

  if (
    hasFlag(tab, [
      "dirtyPublisherDraft",
      "dirty_publisher_draft",
      "publisherDraftDirty",
      "hasDirtyPublisherDraft",
      "dirtyDraft",
      "dirty",
      "hasUnsavedChanges",
      "has_unsaved_changes",
    ]) ||
    nestedFlag(tab, ["publisherDraft", "publisher_draft", "draft"], ["dirty", "modified", "unsaved"])
  ) {
    reasons.push("dirty-publisher-draft");
  }

  return [...new Set(reasons)];
}

function normalizeWindows(windows) {
  const selectedTabIds = new Set();
  const activeBrandIds = new Set();
  for (const window of Array.isArray(windows) ? windows : []) {
    const selected = firstDefined(window, ["selectedTabId", "selected_tab_id", "activeTabId", "active_tab_id"]);
    if (selected != null) {
      selectedTabIds.add(String(selected));
    }
    for (const objectKey of ["selectedTab", "activeTab"]) {
      const objectValue = window?.[objectKey];
      if (objectValue && typeof objectValue === "object") {
        for (const id of allIdsOf(objectValue)) {
          selectedTabIds.add(id);
        }
      } else if (objectValue != null) {
        selectedTabIds.add(String(objectValue));
      }
    }
    if (Array.isArray(window?.selectedTabIds)) {
      for (const id of window.selectedTabIds) {
        selectedTabIds.add(String(id));
      }
    }
    const activeBrand = firstDefined(window, ["activeBrandId", "active_brand_id", "brandId", "brand_id"]);
    if (activeBrand != null) {
      activeBrandIds.add(String(activeBrand));
    }
  }
  return { selectedTabIds, activeBrandIds };
}

function collectTabs(model) {
  const tabs = [];
  const seen = new Set();
  for (const tab of Array.isArray(model?.tabs) ? model.tabs : []) {
    if (tab && typeof tab === "object" && !seen.has(tab)) {
      seen.add(tab);
      tabs.push(tab);
    }
  }
  for (const brand of Array.isArray(model?.brands) ? model.brands : []) {
    for (const tab of Array.isArray(brand?.tabs) ? brand.tabs : []) {
      if (tab && typeof tab === "object" && !seen.has(tab)) {
        const copy = brandIdOfTab(tab) === "" ? { ...tab, brandId: idOf(brand) } : tab;
        seen.add(tab);
        tabs.push(copy);
      }
    }
  }
  return tabs;
}

function brandIsActive(brand, windowActiveBrandIds, tabs) {
  const explicit = firstDefined(brand, ["active", "isActive", "loaded"]);
  if (explicit !== undefined) {
    return truthy(explicit);
  }
  const state = String(firstDefined(brand, ["state", "status"]) ?? "").toLowerCase();
  if (state !== "") {
    return state === "active" || state === "loading" || state === "loaded";
  }
  const id = idOf(brand);
  if (windowActiveBrandIds.has(id)) {
    return true;
  }
  return tabs.some((tab) => brandIdOfTab(tab) === id && isSelectedTab(tab));
}

function candidateSort(a, b) {
  if (a.lastActiveAt !== b.lastActiveAt) {
    return a.lastActiveAt - b.lastActiveAt;
  }
  return compareStrings(a.sortKey, b.sortKey);
}

function maxTabActivity(tabs) {
  let newest = 0;
  for (const tab of tabs) {
    newest = Math.max(newest, activityTime(tab));
  }
  return newest;
}

function normalizeLimit(options) {
  for (const key of ["maxEvictions", "maxCandidates", "targetCount", "needed", "count", "limit"]) {
    const value = options[key];
    if (Number.isSafeInteger(value) && value >= 0) {
      return value;
    }
  }
  return Number.POSITIVE_INFINITY;
}

export function computeEvictionPlan(model = {}, options = {}) {
  const now = timestamp(options.now) ?? timestamp(model.now) ?? Date.now();
  const uploadGraceMs = Number.isFinite(options.uploadGraceMs)
    ? Math.max(0, options.uploadGraceMs)
    : DEFAULT_UPLOAD_GRACE_MS;
  const windows = normalizeWindows(model.windows);
  const allTabs = collectTabs(model);
  const context = { now, uploadGraceMs, selectedTabIds: windows.selectedTabIds };
  const tabsByBrand = new Map();
  const tabDetails = new Map();
  const protectedTabs = [];

  for (const tab of allTabs) {
    const tabId = idOf(tab);
    const brandId = brandIdOfTab(tab);
    const reasons = getProtectionReasons(tab, context);
    const detail = {
      type: "tab",
      id: tabId,
      tabId,
      brandId,
      windowId: firstDefined(tab, ["windowId", "window_id"]) ?? null,
      lastActiveAt: activityTime(tab),
      sortKey: `tab:${tabId}`,
      protectionReasons: reasons,
      protected: reasons.length > 0,
    };
    tabDetails.set(tabId, detail);
    if (!tabsByBrand.has(brandId)) {
      tabsByBrand.set(brandId, []);
    }
    tabsByBrand.get(brandId).push(detail);
    if (detail.protected) {
      protectedTabs.push(detail);
    }
  }

  const brandCandidates = [];
  const activeBrandTabCandidates = [];
  const inactiveBrandPartialTabCandidates = [];
  const protectedBrands = [];

  for (const brand of Array.isArray(model.brands) ? model.brands : []) {
    const brandId = idOf(brand);
    const tabs = [...(tabsByBrand.get(brandId) ?? [])];
    const active = brandIsActive(brand, windows.activeBrandIds, allTabs);
    const brandLastActiveAt = activityTime(brand) || maxTabActivity(tabs);
    const unprotectedTabs = tabs.filter((tab) => !tab.protected);
    const protectedInBrand = tabs.filter((tab) => tab.protected);

    if (!active) {
      if (protectedInBrand.length === 0) {
        brandCandidates.push({
          type: "brand",
          id: brandId,
          brandId,
          tabIds: unprotectedTabs.map((tab) => tab.tabId),
          lastActiveAt: brandLastActiveAt,
          sortKey: `brand:${brandId}`,
          phase: "inactive-brand",
        });
      } else {
        protectedBrands.push({
          type: "brand",
          id: brandId,
          brandId,
          lastActiveAt: brandLastActiveAt,
          protectionReasons: [...new Set(protectedInBrand.flatMap((tab) => tab.protectionReasons))],
        });
        inactiveBrandPartialTabCandidates.push(
          ...unprotectedTabs.map((tab) => ({ ...tab, phase: "inactive-brand-tab" })),
        );
      }
      continue;
    }

    activeBrandTabCandidates.push(
      ...unprotectedTabs.map((tab) => ({ ...tab, phase: "active-brand-inactive-tab" })),
    );
  }

  brandCandidates.sort(candidateSort);
  inactiveBrandPartialTabCandidates.sort(candidateSort);
  activeBrandTabCandidates.sort(candidateSort);

  const candidates = [
    ...brandCandidates,
    ...inactiveBrandPartialTabCandidates,
    ...activeBrandTabCandidates,
  ];
  const limit = normalizeLimit(options);
  const victims = candidates.slice(0, limit);

  return {
    now,
    uploadGraceMs,
    candidates,
    victims,
    evictBrandIds: victims.filter((candidate) => candidate.type === "brand").map((candidate) => candidate.brandId),
    evictTabIds: victims.flatMap((candidate) =>
      candidate.type === "brand" ? candidate.tabIds : [candidate.tabId],
    ),
    protected: protectedTabs.sort(candidateSort),
    protectedTabIds: protectedTabs.map((tab) => tab.tabId).sort(compareStrings),
    protectedBrands,
    reasonsByTabId: Object.fromEntries(
      Array.from(tabDetails.values()).map((tab) => [tab.tabId, [...tab.protectionReasons]]),
    ),
  };
}

export function selectEvictionCandidates(model = {}, options = {}) {
  return computeEvictionPlan(model, options).candidates;
}

export function selectEvictionVictims(model = {}, options = {}) {
  return computeEvictionPlan(model, options).victims;
}

export function selectTabsToUnload(model = {}, options = {}) {
  return computeEvictionPlan(model, options).evictTabIds;
}
