const EXACT_SENSITIVE_PARAMS = new Set([
  "code",
  "state",
  "id_token",
  "access_token",
  "refresh_token",
  "token",
  "sig",
  "signature",
  "reset",
  "password",
  "secret",
  "session",
]);

const SENSITIVE_PARAM_PREFIXES = ["x-amz-", "x-goog-", "oauth_"];

export const DEFAULT_RELOAD_WINDOW_MS = 3000;
export const DEFAULT_SPA_CHURN_WINDOW_MS = 10000;

function compactSegment(segment) {
  return segment.toLowerCase().replace(/[\s_\-.]+/g, "");
}

function decodePathSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function isSensitiveQueryParam(name) {
  if (typeof name !== "string") {
    return false;
  }
  const normalized = name.trim().toLowerCase();
  if (normalized === "") {
    return false;
  }
  return (
    EXACT_SENSITIVE_PARAMS.has(normalized) ||
    SENSITIVE_PARAM_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  );
}

export function isSensitivePath(pathname) {
  if (typeof pathname !== "string" || pathname === "") {
    return false;
  }
  const segments = pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => compactSegment(decodePathSegment(segment)));
  if (segments.length === 0) {
    return false;
  }

  const hasOAuthishSegment = segments.some(
    (segment) =>
      segment.includes("oauth") ||
      segment.includes("oidc") ||
      segment.includes("saml") ||
      segment === "sso" ||
      segment.startsWith("sso"),
  );
  const hasCallbackishSegment = segments.some(
    (segment) =>
      segment.includes("callback") ||
      segment === "code" ||
      segment === "response" ||
      segment === "redirect",
  );

  if (
    (hasOAuthishSegment && hasCallbackishSegment) ||
    segments.some(
      (segment) =>
        segment === "callback" ||
        segment === "authcallback" ||
        segment === "signinoidc" ||
        segment === "signinoauth" ||
        segment === "oauthcallback" ||
        segment === "oauth2callback",
    )
  ) {
    return true;
  }

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const next = segments[index + 1] ?? "";
    if (
      segment === "reset" ||
      segment === "resetpassword" ||
      segment === "passwordreset" ||
      segment === "forgotpassword" ||
      segment === "recoverpassword" ||
      segment === "passwordrecovery" ||
      (segment === "password" && (next === "reset" || next === "recover")) ||
      (segment === "account" && next === "recovery") ||
      (segment === "auth" && next === "reset")
    ) {
      return true;
    }
  }
  return false;
}

function inputUrlAndMethod(input) {
  if (input && typeof input === "object") {
    return {
      url: input.url ?? input.href ?? input.spec,
      method: typeof input.method === "string" ? input.method.toUpperCase() : null,
    };
  }
  return { url: input, method: null };
}

function copyParamsWithoutSensitive(searchParams) {
  const kept = [];
  const removed = [];
  for (const [key, value] of searchParams) {
    if (isSensitiveQueryParam(key)) {
      if (!removed.includes(key)) {
        removed.push(key);
      }
    } else {
      kept.push([key, value]);
    }
  }
  return { kept, removed };
}

function serializeParams(pairs) {
  const params = new URLSearchParams();
  for (const [key, value] of pairs) {
    params.append(key, value);
  }
  return params.toString();
}

function sanitizeQueryString(queryString, removedOut) {
  const params = new URLSearchParams(queryString);
  const { kept, removed } = copyParamsWithoutSensitive(params);
  removedOut.push(...removed);
  return serializeParams(kept);
}

function sanitizeFragmentParams(fragment, removedOut) {
  const kept = [];
  for (const field of fragment.split("&")) {
    const hasValue = field.includes("=");
    for (const [key, value] of new URLSearchParams(field)) {
      const paramName = hasValue ? key.replace(/^\/+/, "") : key;
      if (isSensitiveQueryParam(paramName)) {
        removedOut.push(paramName);
      } else {
        kept.push(hasValue && !key.includes("/") ? serializeParams([[key, value]]) : field);
      }
    }
  }
  return kept.join("&");
}

function isSensitiveFragmentPath(fragment) {
  const [firstField] = fragment.split("&", 1);
  // Slashes in a plain key=value field can be part of the parameter value.
  return !/^[^/=]+=/.test(firstField) && isSensitivePath(firstField);
}

function sanitizeFragment(url, removedOut) {
  const rawFragment = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
  const queryIndex = rawFragment.indexOf("?");
  const pathPart = queryIndex === -1 ? rawFragment : rawFragment.slice(0, queryIndex);
  const sanitizedPath = /[&=]/.test(pathPart) ? sanitizeFragmentParams(pathPart, removedOut) : pathPart;
  const sanitizedQuery = queryIndex === -1
    ? ""
    : sanitizeQueryString(rawFragment.slice(queryIndex + 1), removedOut);
  return {
    fragment: sanitizedQuery ? `${sanitizedPath}?${sanitizedQuery}` : sanitizedPath,
    sensitivePath: isSensitiveFragmentPath(pathPart) || isSensitiveFragmentPath(sanitizedPath),
  };
}

function canonicalizeUrlString(urlString) {
  const url = new URL(urlString);
  const pairs = [];
  for (const [key, value] of url.searchParams) {
    pairs.push([key, value]);
  }
  pairs.sort((a, b) => {
    const aKey = `${a[0]}\u0000${a[1]}`;
    const bKey = `${b[0]}\u0000${b[1]}`;
    return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
  });
  url.search = serializeParams(pairs);
  return url.href;
}

function makeInspection(reason, extra = {}) {
  return {
    ok: false,
    url: null,
    canonicalUrl: null,
    restorable: false,
    reason,
    removedQueryParams: [],
    strippedUserinfo: false,
    sensitivePath: false,
    method: null,
    ...extra,
  };
}

export function inspectUrl(input, options = {}) {
  const { url: rawUrl, method } = inputUrlAndMethod(input);
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
    return makeInspection("invalid-url", { method });
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return makeInspection("invalid-url", { method });
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return makeInspection("unsupported-scheme", { method });
  }

  const strippedUserinfo = parsed.username !== "" || parsed.password !== "";
  parsed.username = "";
  parsed.password = "";

  const removedQueryParams = [];
  const { kept, removed } = copyParamsWithoutSensitive(parsed.searchParams);
  removedQueryParams.push(...removed);
  parsed.search = serializeParams(kept);

  const fragmentResult = sanitizeFragment(parsed, removedQueryParams);
  parsed.hash = fragmentResult.fragment ? `#${fragmentResult.fragment}` : "";
  const sensitivePath = isSensitivePath(parsed.pathname) || fragmentResult.sensitivePath;
  if (sensitivePath && options.allowSensitivePaths !== true) {
    return makeInspection("sensitive-path", {
      method,
      removedQueryParams: [...new Set(removedQueryParams)],
      strippedUserinfo,
      sensitivePath: true,
    });
  }

  const url = parsed.href;
  const canonicalUrl = canonicalizeUrlString(url);
  const restorableMethod = method === null || method === "GET";
  return {
    ok: true,
    url,
    canonicalUrl,
    restorable: restorableMethod,
    reason: restorableMethod ? null : "non-get-method",
    removedQueryParams: [...new Set(removedQueryParams)],
    strippedUserinfo,
    sensitivePath,
    method,
  };
}

export function sanitizeUrl(input, options = {}) {
  const inspected = inspectUrl(input, options);
  return inspected.ok ? inspected.url : null;
}

export function sanitizeUrlForHistory(input, options = {}) {
  return sanitizeUrl(input, options);
}

export function sanitizeUrlForRestore(input, options = {}) {
  const inspected = inspectUrl(input, options);
  return inspected.ok && inspected.restorable ? inspected.url : null;
}

function timestampFromEntry(entry, fallback) {
  if (typeof entry === "number" && Number.isFinite(entry)) {
    return entry;
  }
  if (entry && typeof entry === "object") {
    for (const key of ["timestamp", "time", "visitedAt", "visited_at", "lastVisitTime", "date"]) {
      const value = entry[key];
      if (typeof value === "number" && Number.isFinite(value)) {
        return value;
      }
      if (value instanceof Date) {
        return value.getTime();
      }
    }
  }
  return fallback;
}

function metadataFromArgs(entry, timestampOrMetadata, metadata) {
  if (timestampOrMetadata && typeof timestampOrMetadata === "object" && !(timestampOrMetadata instanceof Date)) {
    return {
      timestamp: timestampFromEntry(entry, timestampFromEntry(timestampOrMetadata, Date.now())),
      metadata: timestampOrMetadata,
    };
  }
  const timestamp =
    typeof timestampOrMetadata === "number" && Number.isFinite(timestampOrMetadata)
      ? timestampOrMetadata
      : timestampOrMetadata instanceof Date
        ? timestampOrMetadata.getTime()
        : timestampFromEntry(entry, Date.now());
  return { timestamp, metadata: metadata ?? {} };
}

function isSameDocumentNavigation(entry, metadata) {
  const source = entry && typeof entry === "object" ? entry : {};
  return Boolean(
    metadata.sameDocument ||
      metadata.same_document ||
      metadata.spa ||
      metadata.isSpa ||
      source.sameDocument ||
      source.same_document ||
      source.spa ||
      source.isSpa ||
      source.navigationType === "same-document" ||
      source.navigationType === "spa" ||
      metadata.navigationType === "same-document" ||
      metadata.navigationType === "spa",
  );
}

function spaKey(canonicalUrl) {
  try {
    const url = new URL(canonicalUrl);
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return canonicalUrl;
  }
}

function hashlessKey(canonicalUrl) {
  try {
    const url = new URL(canonicalUrl);
    url.hash = "";
    return url.href;
  } catch {
    return canonicalUrl;
  }
}

function isReloadNavigation(entry, metadata) {
  const source = entry && typeof entry === "object" ? entry : {};
  return Boolean(
    metadata.reload ||
      metadata.isReload ||
      source.reload ||
      source.isReload ||
      metadata.navigationType === "reload" ||
      source.navigationType === "reload",
  );
}

export function createUrlDeduplicator(options = {}) {
  const reloadWindowMs = Number.isFinite(options.reloadWindowMs)
    ? Math.max(0, options.reloadWindowMs)
    : DEFAULT_RELOAD_WINDOW_MS;
  const spaChurnWindowMs = Number.isFinite(options.spaChurnWindowMs)
    ? Math.max(0, options.spaChurnWindowMs)
    : DEFAULT_SPA_CHURN_WINDOW_MS;
  let last = null;

  return {
    shouldRecord(entry, timestampOrMetadata, metadata) {
      const inspected = inspectUrl(entry, options);
      if (!inspected.ok) {
        return {
          record: false,
          url: null,
          canonicalUrl: null,
          reason: inspected.reason,
          duplicateOf: null,
        };
      }

      const timing = metadataFromArgs(entry, timestampOrMetadata, metadata);
      const sameDocument = isSameDocumentNavigation(entry, timing.metadata);
      const reload = isReloadNavigation(entry, timing.metadata);
      const exactKey = inspected.canonicalUrl;
      const documentKey = spaKey(inspected.canonicalUrl);
      const fragmentlessKey = hashlessKey(inspected.canonicalUrl);
      let result = {
        record: true,
        url: inspected.url,
        canonicalUrl: inspected.canonicalUrl,
        reason: null,
        duplicateOf: null,
        timestamp: timing.timestamp,
      };

      if (last) {
        const delta = Math.abs(timing.timestamp - last.timestamp);
        if (exactKey === last.exactKey && (delta <= reloadWindowMs || reload)) {
          result = {
            ...result,
            record: false,
            reason: "duplicate-reload",
            duplicateOf: last.canonicalUrl,
          };
        } else if (
          delta <= spaChurnWindowMs &&
          (
            (sameDocument && documentKey === last.documentKey) ||
            (fragmentlessKey === last.fragmentlessKey && exactKey !== last.exactKey)
          )
        ) {
          result = {
            ...result,
            record: false,
            reason: "rapid-spa-churn",
            duplicateOf: last.canonicalUrl,
          };
        }
      }

      last = {
        exactKey,
        documentKey,
        fragmentlessKey,
        timestamp: timing.timestamp,
        canonicalUrl: inspected.canonicalUrl,
      };
      return result;
    },
    reset() {
      last = null;
    },
  };
}

function materializeEntry(entry, sanitizedUrl) {
  if (entry && typeof entry === "object") {
    return { ...entry, url: sanitizedUrl, sanitizedUrl };
  }
  return sanitizedUrl;
}

export function deduplicateHistoryEntriesDetailed(entries, options = {}) {
  const deduplicator = createUrlDeduplicator(options);
  const acceptedEntries = [];
  const suppressedEntries = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const result = deduplicator.shouldRecord(entry);
    if (result.record) {
      acceptedEntries.push(materializeEntry(entry, result.url));
    } else {
      suppressedEntries.push({ entry, reason: result.reason, duplicateOf: result.duplicateOf });
    }
  }
  return { entries: acceptedEntries, acceptedEntries, suppressedEntries };
}

export function deduplicateHistoryEntries(entries, options = {}) {
  return deduplicateHistoryEntriesDetailed(entries, options).entries;
}
