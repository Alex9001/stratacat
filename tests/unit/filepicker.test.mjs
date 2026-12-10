import assert from "node:assert/strict";
import test from "node:test";

import {
  isPathInside,
  normalizePathString,
  resolvePickerDirectory,
  resolvePickerDirectoryDetailed,
} from "../../overlay/browser/components/brandbrowser/core/BrandFileGuardLogic.mjs";

const windows = { win32: true };

test("Windows drive picker paths use backslashes for filesystem checks and display", () => {
  const lastDir = "C:/Users/Brand/./Uploads";
  const directory = String.raw`c:\Users\Brand\Uploads`;
  const result = resolvePickerDirectoryDetailed({ lastDir }, {
    ...windows,
    existsFn: path => path === directory,
  });

  assert.equal(result.directory, directory);
  assert.equal(result.canonicalPath, "c:/Users/Brand/Uploads");
  assert.equal(result.source, "lastDir");
});

test("Windows UNC paths retain the server and share as a single root", () => {
  const lastDir = String.raw`\\Server\Share\work\..\Uploads`;
  const directory = String.raw`\\Server\Share\Uploads`;
  assert.equal(resolvePickerDirectory({ lastDir }, {
    ...windows,
    existsFn: path => path === directory,
  }), directory);
  assert.equal(normalizePathString("//Server/Share/../../Uploads", windows), "//Server/Share/Uploads");
  assert.equal(isPathInside(directory, "//server/share", windows), true);
  assert.equal(isPathInside(directory, "//server/share-other", windows), false);
  assert.equal(isPathInside(directory, "//other-server/share", windows), false);
});

test("Windows picker falls back to a native drive path after a cross-brand parent traversal", () => {
  const brand = {
    id: "current",
    lastDir: String.raw`C:\Brands\Current\..\OTHER\Documents`,
    uploadRoot: "D:/Current/Uploads",
  };
  const directory = String.raw`d:\Current\Uploads`;
  const result = resolvePickerDirectoryDetailed(brand, {
    ...windows,
    brands: [{ id: "other", basePath: "c:/brands/other" }],
    purpose: "upload",
  });

  assert.equal(result.directory, directory);
  assert.equal(result.source, "uploadRoot");
  assert.equal(result.rejected[0].reason, "inside-other-brand-root");
  assert.equal(result.rejected[0].conflictBrandId, "other");
});

test("Windows picker probes native UNC ancestors and rejects canonical escapes", () => {
  const brand = {
    id: "current",
    lastDir: "//server/current/link/Missing",
    basePath: "//server/current/Files",
  };
  const directory = String.raw`\\server\current\Files`;
  const result = resolvePickerDirectoryDetailed(brand, {
    ...windows,
    brands: [{ id: "other", basePath: "//SERVER/Other" }],
    existsFn: path => [directory, String.raw`\\server\current\link\Missing`].includes(path),
    realpathFn(path) {
      if (path === String.raw`\\server\current\link`) {
        return String.raw`\\Server\Other`;
      }
      return path;
    },
  });

  assert.equal(result.directory, directory);
  assert.equal(result.source, "base");
  assert.equal(result.rejected[0].reason, "inside-other-brand-root");
  assert.equal(result.rejected[0].canonicalPath, "//Server/Other/Missing");
});
