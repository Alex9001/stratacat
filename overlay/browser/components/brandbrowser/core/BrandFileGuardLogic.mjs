export function slugifyBrandName(name, options = {}) {
  const fallback = options?.fallback ?? "brand";
  const maxLength = Number.isSafeInteger(options?.maxLength) && options.maxLength > 0
    ? options.maxLength
    : 80;
  if (typeof name !== "string") {
    return fallback;
  }
  let slug = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  if (slug.length > maxLength) {
    slug = slug.slice(0, maxLength);
    const lastSeparator = slug.lastIndexOf("-");
    if (lastSeparator > 0) {
      slug = slug.slice(0, lastSeparator);
    }
  }
  slug = slug.replace(/^-+|-+$/g, "");
  return slug || fallback;
}

function isWindows(options) {
  return options?.win32 ?? options?.windows ?? false;
}

function withPlatformSeparators(path, options) {
  return isWindows(options) ? path.replace(/\\/g, "/") : path;
}

function hasParentSegment(path, options) {
  return withPlatformSeparators(path, options).split("/").includes("..");
}

export function normalizePathString(path, options = {}) {
  if (typeof path !== "string") {
    return "";
  }
  let value = withPlatformSeparators(path, options);
  if (value === "") {
    return "";
  }

  let prefix = "";
  let rest = value;
  const driveMatch = /^([a-zA-Z]:)(?:\/(.*))?$/.exec(value);
  if (isWindows(options) && driveMatch) {
    prefix = driveMatch[1].toLowerCase();
    rest = driveMatch[2] ?? "";
  } else if (value.startsWith("/")) {
    prefix = "/";
    rest = value.replace(/^\/+/, "");
  }
  rest = rest.replace(/\/{2,}/g, "/");

  const segments = [];
  for (const segment of rest.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (prefix === "") {
        segments.push("..");
      }
      continue;
    }
    segments.push(segment);
  }

  const body = segments.join("/");
  if (prefix === "") {
    return body === "" ? "." : body;
  }
  if (prefix === "/") {
    return body === "" ? "/" : `/${body}`;
  }
  return body === "" ? `${prefix}/` : `${prefix}/${body}`;
}

export function isAbsolutePathString(path, options = {}) {
  if (typeof path !== "string" || path.trim() === "") {
    return false;
  }
  return path.startsWith("/") ||
    (isWindows(options) && (/^[a-zA-Z]:[\\/]/.test(path) || /^\\\\[^\\]/.test(path)));
}

function comparisonKey(path, caseSensitive) {
  return caseSensitive === false ? path.toLowerCase() : path;
}

export function isPathInside(path, root, options = {}) {
  const caseSensitive = options?.caseSensitive ?? !isWindows(options);
  const normalizedPath = normalizePathString(path, options);
  const normalizedRoot = normalizePathString(root, options);
  if (!normalizedPath || !normalizedRoot) {
    return false;
  }
  const child = comparisonKey(normalizedPath, caseSensitive);
  const parent = comparisonKey(normalizedRoot, caseSensitive);
  return child === parent || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

function firstDefined(object, keys) {
  if (!object || typeof object !== "object") {
    return undefined;
  }
  for (const key of keys) {
    if (object[key] != null && object[key] !== "") {
      return object[key];
    }
  }
  return undefined;
}

function brandId(brand) {
  const value = firstDefined(brand, ["id", "brandId", "brand_id", "uuid"]);
  return value == null ? null : String(value);
}

function brandRoots(brand, options) {
  if (!brand || typeof brand !== "object") {
    return [];
  }
  const roots = [
    ["base", firstDefined(brand, ["basePath", "base_path", "rootPath", "root_path", "root", "path"])],
    ["uploadRoot", firstDefined(brand, ["uploadRoot", "upload_root"])],
    ["downloadRoot", firstDefined(brand, ["downloadRoot", "download_root"])],
  ];
  const seen = new Set();
  const result = [];
  for (const [field, value] of roots) {
    if (typeof value !== "string" || value.trim() === "") {
      continue;
    }
    const normalized = normalizePathString(value, options);
    const key = hasParentSegment(value, options) ? value : normalized;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push({ field, path: value, normalized });
  }
  return result;
}

function splitPath(path, options) {
  if (path.startsWith("/")) {
    const rest = path.slice(1);
    return { root: "/", segments: rest === "" ? [] : rest.split("/") };
  }
  const driveMatch = /^([a-zA-Z]:\/)(.*)$/.exec(path);
  if (isWindows(options) && driveMatch) {
    return {
      root: driveMatch[1],
      segments: driveMatch[2] === "" ? [] : driveMatch[2].split("/"),
    };
  }
  return { root: "", segments: path === "" || path === "." ? [] : path.split("/") };
}

function joinPath(root, segments) {
  const body = segments.join("/");
  if (root === "/") {
    return body === "" ? "/" : `/${body}`;
  }
  if (root !== "") {
    return body === "" ? root : `${root}${body}`;
  }
  return body === "" ? "." : body;
}

function attemptRealpath(realpathFn, path) {
  try {
    const resolved = realpathFn(path);
    return typeof resolved === "string" && resolved.trim() !== "" ? resolved : null;
  } catch {
    return null;
  }
}

function canonicalPath(path, options) {
  const { realpathFn } = options;
  if (typeof realpathFn !== "function") {
    return normalizePathString(path, options);
  }

  const direct = attemptRealpath(realpathFn, path);
  if (direct !== null && direct !== path) {
    return normalizePathString(direct, options);
  }

  // Probe unresolved parents for paths whose final component does not exist yet.
  const { root, segments } = splitPath(withPlatformSeparators(path, options).replace(/\/+/g, "/"), options);
  for (let length = segments.length - 1; length >= 0; length -= 1) {
    const ancestor = joinPath(root, segments.slice(0, length));
    const resolvedAncestor = attemptRealpath(realpathFn, ancestor);
    if (resolvedAncestor !== null && resolvedAncestor !== ancestor) {
      return normalizePathString(`${resolvedAncestor}/${segments.slice(length).join("/")}`, options);
    }
  }
  return normalizePathString(path, options);
}

function pathExists(path, existsFn) {
  if (typeof existsFn !== "function") {
    return true;
  }
  try {
    return existsFn(path) === true;
  } catch {
    return false;
  }
}

function sameBrand(a, b) {
  if (!a || !b) {
    return false;
  }
  if (a === b) {
    return true;
  }
  const aId = brandId(a);
  const bId = brandId(b);
  return aId !== null && bId !== null && aId === bId;
}

function otherBrandRootDescriptors(currentBrand, brands, options) {
  const descriptors = [];
  for (const other of Array.isArray(brands) ? brands : []) {
    if (!other || sameBrand(other, currentBrand)) {
      continue;
    }
    for (const root of brandRoots(other, options)) {
      descriptors.push({
        brand: other,
        brandId: brandId(other),
        field: root.field,
        root: root.normalized,
        canonicalRoot: canonicalPath(root.path, options),
      });
    }
  }
  return descriptors;
}

function insideOtherBrandRoot(candidate, canonicalCandidate, descriptors, options) {
  return descriptors.find(
    (descriptor) =>
      isPathInside(candidate, descriptor.root, options) ||
      isPathInside(canonicalCandidate, descriptor.canonicalRoot, options),
  );
}

function normalizeResolveOptions(options) {
  if (Array.isArray(options)) {
    return { brands: options };
  }
  return options && typeof options === "object" ? options : {};
}

function candidateKindOrder(purpose) {
  if (purpose === "upload") {
    return ["uploadRoot", "base"];
  }
  if (purpose === "download") {
    return ["downloadRoot", "base"];
  }
  return ["uploadRoot", "downloadRoot", "base"];
}

function rootForKind(brand, kind, options) {
  return brandRoots(brand, options).find((root) => root.field === kind);
}

export function resolvePickerDirectoryDetailed(brand, optionsInput = {}) {
  const options = normalizeResolveOptions(optionsInput);
  const existsFn = options.existsFn;
  const brands = options.brands ?? options.allBrands ?? options.otherBrands ?? [];
  const purpose = String(options.purpose ?? options.kind ?? options.type ?? "").toLowerCase();
  const rejected = [];
  const otherRoots = otherBrandRootDescriptors(brand, brands, options);

  const evaluate = (candidate, source) => {
    if (typeof candidate !== "string" || candidate.trim() === "") {
      rejected.push({ source, candidate: null, reason: "missing" });
      return null;
    }
    if (!isAbsolutePathString(candidate, options)) {
      rejected.push({ source, candidate, reason: "not-absolute" });
      return null;
    }
    const resolved = canonicalPath(candidate, options);
    const normalized = normalizePathString(candidate, options);
    const directory = hasParentSegment(candidate, options) ? resolved : normalized;
    if (!pathExists(directory, existsFn)) {
      rejected.push({ source, candidate: directory, reason: "missing" });
      return null;
    }
    const conflict = insideOtherBrandRoot(normalized, resolved, otherRoots, options);
    if (conflict) {
      rejected.push({
        source,
        candidate: normalized,
        canonicalPath: resolved,
        reason: "inside-other-brand-root",
        conflictBrandId: conflict.brandId,
        conflictRoot: conflict.root,
        conflictField: conflict.field,
      });
      return null;
    }
    return { directory, canonicalPath: resolved, source };
  };

  const lastDir = firstDefined(brand, ["lastDir", "last_dir", "pickerLastDir", "picker_last_dir"]);
  const preferred = evaluate(lastDir, "lastDir");
  if (preferred) {
    return { ...preferred, rejected };
  }

  for (const kind of candidateKindOrder(purpose)) {
    const root = rootForKind(brand, kind, options);
    const resolved = evaluate(root?.path, kind);
    if (resolved) {
      return { ...resolved, rejected };
    }
  }

  return { directory: null, canonicalPath: null, source: "none", rejected };
}

export function resolvePickerDirectory(brand, options = {}) {
  return resolvePickerDirectoryDetailed(brand, options).directory;
}

function normalizeDetectArguments(filePath, currentBrand, options) {
  if (filePath && typeof filePath === "object" && !Array.isArray(filePath)) {
    const input = filePath;
    return {
      filePath: input.filePath ?? input.path ?? input.targetPath ?? input.target_path,
      currentBrand: input.currentBrand ?? input.brand ?? null,
      options: input.options ?? input,
    };
  }
  return { filePath, currentBrand, options: options && typeof options === "object" ? options : {} };
}

export function detectCrossBrandFile(filePathInput, currentBrandInput = null, optionsInput = {}) {
  const normalizedInput = normalizeDetectArguments(filePathInput, currentBrandInput, optionsInput);
  const filePath = normalizedInput.filePath;
  const currentBrand = normalizedInput.currentBrand;
  const options = normalizedInput.options;
  if (typeof filePath !== "string" || filePath.trim() === "") {
    return [];
  }

  const canonicalTarget = canonicalPath(filePath, options);
  const lexicalPath = normalizePathString(filePath, options);
  const currentBrandId = brandId(currentBrand);
  const brands = options.brands ?? options.allBrands ?? options.otherBrands ?? [];
  const conflicts = [];

  for (const candidateBrand of Array.isArray(brands) ? brands : []) {
    if (!candidateBrand || sameBrand(candidateBrand, currentBrand)) {
      continue;
    }
    const candidateId = brandId(candidateBrand);
    if (currentBrandId !== null && candidateId === currentBrandId) {
      continue;
    }

    const matches = [];
    for (const root of brandRoots(candidateBrand, options)) {
      const canonicalRoot = canonicalPath(root.path, options);
      const lexicalMatch = isPathInside(lexicalPath, root.normalized, options);
      const canonicalMatch = isPathInside(canonicalTarget, canonicalRoot, options);
      if (lexicalMatch || canonicalMatch) {
        matches.push({
          field: root.field,
          root: root.normalized,
          canonicalRoot,
          lexicalMatch,
          canonicalMatch,
        });
      }
    }

    if (matches.length > 0) {
      matches.sort((a, b) => b.root.length - a.root.length || (a.field < b.field ? -1 : a.field > b.field ? 1 : 0));
      const primary = matches[0];
      conflicts.push({
        brandId: candidateId,
        brandName: candidateBrand.name ?? null,
        filePath: lexicalPath,
        canonicalPath: canonicalTarget,
        brandRoot: primary.root,
        canonicalBrandRoot: primary.canonicalRoot,
        field: primary.field,
        conflictType: "inside-brand-root",
        matchedRoots: matches,
      });
    }
  }

  conflicts.sort((a, b) => {
    const aId = a.brandId ?? "";
    const bId = b.brandId ?? "";
    return aId < bId ? -1 : aId > bId ? 1 : 0;
  });
  return conflicts;
}

export function isCrossBrandFile(filePath, currentBrand, options = {}) {
  return detectCrossBrandFile(filePath, currentBrand, options).length > 0;
}
