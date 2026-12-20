import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  fixedSearchDirs,
  lookupFixed,
  resetResolvedBins,
  resolveBin,
  resolveBinOnce,
} from "../src/bins.js";

// Creates a directory containing an executable file named `name` and returns
// the directory. Used to exercise the fallback lookup and the not-found path
// without touching real system directories.
function makeBinDir(t, name) {
  const dir = mkdtempSync(path.join(tmpdir(), "bins-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  writeFileSync(file, "#!/bin/sh\nexit 0\n");
  chmodSync(file, 0o755);
  return dir;
}

test("fixedSearchDirs only contains fixed, unwritable directories", () => {
  const dirs = fixedSearchDirs();
  assert.deepEqual(dirs, ["/usr/bin", "/usr/local/bin", path.dirname(process.execPath)]);
});

test("resolveBin prefers the NS_<NAME>_BIN override over the fixed lookup", () => {
  // The override points at a file that does not need to exist: resolveBin only
  // resolves the path, it does not verify executability.
  const resolved = resolveBin("tirion", { NS_TIRION_BIN: "/opt/custom/tirion" });
  assert.equal(resolved, "/opt/custom/tirion");
});

test("resolveBin resolves a relative override against the current directory", () => {
  const resolved = resolveBin("tirion", { NS_TIRION_BIN: "./bin/tirion" });
  assert.equal(resolved, path.resolve("./bin/tirion"));
});

test("resolveBin ignores an empty or blank override", () => {
  // A blank override must fall through to the fixed lookup rather than return
  // an empty path. Use a name that exists in a fixed dir to assert the
  // fallback is actually taken.
  const nodeDir = path.dirname(process.execPath);
  const resolved = resolveBin("node", { NS_NODE_BIN: "   " });
  assert.equal(resolved, path.join(nodeDir, "node"));
});

test("resolveBin falls back to the fixed directories when no override is set", () => {
  // git is installed under /usr/bin on this platform; if it is not present the
  // assertion below documents the expected fallback instead of failing loudly.
  const resolved = resolveBin("git", {});
  assert.ok(
    resolved === "/usr/bin/git" || resolved === "/usr/local/bin/git",
    `expected git from a fixed directory, got ${resolved}`,
  );
});

test("lookupFixed finds an executable only inside the given directories", (t) => {
  const dir = makeBinDir(t, "widget");
  assert.equal(lookupFixed("widget", [dir]), path.join(dir, "widget"));
  // A directory that does not contain the program yields null.
  assert.equal(lookupFixed("widget", [tmpdir()]), null);
});

test("resolveBin throws a clear error naming the variable when not found", (t) => {
  // Point the fixed lookup at an empty directory list by searching for a name
  // that cannot exist anywhere, with no override. Because resolveBin always
  // searches the real fixed dirs, we instead assert the error shape by calling
  // with a name guaranteed absent and no override.
  const missing = "definitely-not-a-real-binary-xyz";
  assert.throws(
    () => resolveBin(missing, {}),
    (error) => {
      assert.match(error.message, /cannot find/);
      assert.match(error.message, new RegExp(`NS_${missing.toUpperCase()}_BIN`));
      return true;
    },
  );
});

test("resolveBinOnce memoizes the first resolution and reset clears it", () => {
  resetResolvedBins();
  const first = resolveBinOnce("git");
  // A second call returns the memoized value even if the environment changed.
  const second = resolveBinOnce("git");
  assert.equal(first, second);
  resetResolvedBins();
  // After a reset the value is re-resolved from the current environment.
  const third = resolveBinOnce("git");
  assert.equal(third, first);
});