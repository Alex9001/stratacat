import assert from "node:assert/strict";
import test from "node:test";

import {
  detectCrossBrandFile,
  isAbsolutePathString,
  isPathInside,
  normalizePathString,
  resolvePickerDirectoryDetailed,
  slugifyBrandName,
} from "../../overlay/browser/components/brandbrowser/core/BrandFileGuardLogic.mjs";

const current = { id: "current", uploadRoot: "/current" };
const other = { id: "other", downloadRoot: "/other" };

test("null options use the default POSIX path and slug rules", () => {
  const path = "/other/..\\public";
  assert.equal(normalizePathString(path, null), path);
  assert.equal(isAbsolutePathString("C:\\other", null), false);
  assert.equal(isPathInside(path, "/other", null), true);
  assert.equal(isPathInside(path, "/Other", null), false);
  assert.equal(slugifyBrandName("My Brand", null), "my-brand");
});

test("POSIX containment preserves literal backslashes next to parent segments", () => {
  for (const path of ["/other/..\\public", "/other/\\..\\..\\public", "/other/dir\\.."]) {
    assert.equal(normalizePathString(path), path);
    assert.equal(isPathInside(path, other.downloadRoot), true);
    const [match] = detectCrossBrandFile(path, current, { brands: [other] });
    assert.equal(match.filePath, path);
    assert.equal(match.canonicalPath, path);
    assert.equal(match.brandId, other.id);
  }
  assert.equal(isPathInside("/other\\sibling/file", other.downloadRoot), false);
  assert.equal(normalizePathString("/other/x\\y/../z"), "/other/z");
});

test("POSIX brand roots and picker directories can contain literal backslashes", () => {
  const brand = { ...other, downloadRoot: "/vol/other\\private" };
  const path = brand.downloadRoot + "/docs";
  const result = resolvePickerDirectoryDetailed({ ...current, lastDir: path }, {
    brands: [brand],
    caseSensitive: false,
  });
  assert.equal(result.directory, current.uploadRoot);
  assert.equal(result.rejected[0].conflictRoot, brand.downloadRoot);
  assert.equal(resolvePickerDirectoryDetailed({ ...current, lastDir: "/vol/other/private" }, {
    brands: [brand],
  }).source, "lastDir");
});

test("canonical parent lookup preserves POSIX ancestor names and missing tails", () => {
  const link = "/current/link\\name";
  const tail = "/new\\dir/..\\public";
  const options = {
    brands: [other],
    realpathFn(path) {
      if (path === link) {
        return other.downloadRoot;
      }
      throw new Error("unresolved");
    },
  };
  const [match] = detectCrossBrandFile(link + tail, current, options);
  assert.equal(match.canonicalPath, other.downloadRoot + tail);
  assert.equal(match.matchedRoots[0].lexicalMatch, false);
  assert.equal(match.matchedRoots[0].canonicalMatch, true);
});

test("drive and UNC paths require Windows semantics", () => {
  for (const path of ["C:\\other\\dir", "\\\\server\\share\\dir"]) {
    assert.equal(isAbsolutePathString(path), false);
    assert.equal(isAbsolutePathString(path, { win32: true }), true);
  }
  const brand = { ...other, downloadRoot: "C:\\Other" };
  const [match] = detectCrossBrandFile("c:\\other\\dir\\..\\file", current, {
    win32: true,
    brands: [brand],
  });
  assert.equal(match.brandId, other.id);
  assert.equal(match.filePath, "c:/other/file");
});
