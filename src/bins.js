// Resolves the programs this app launches (git, npm, tirion) to absolute
// paths once at startup. Bare names resolved through PATH are rejected by
// static analysis ("Make sure the PATH variable only contains fixed,
// unwritable directories"), so every launch site goes through resolveBin
// instead: an NS_<NAME>_BIN environment override first, then a lookup that
// only searches fixed, unwritable directories.
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import path from "node:path";

// The only directories a bare-name fallback may search: system directories
// and the directory of the running node executable (process.execPath). User
// and project directories are never consulted.
export function fixedSearchDirs() {
  return ["/usr/bin", "/usr/local/bin", path.dirname(process.execPath)];
}

function isExecutable(candidate) {
  if (!existsSync(candidate)) return false;
  try {
    // X_OK works for both files and symlinks to files.
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function lookupFixed(name, dirs = fixedSearchDirs()) {
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

// Resolves one executable: NS_<NAME>_BIN first, then the fixed-directory
// lookup. name must be the bare program name (for example "git"); the
// override is the only source that may supply another path.
export function resolveBin(name, env = process.env) {
  const override = env[`NS_${name.toUpperCase()}_BIN`];
  if (typeof override === "string" && override.trim() !== "") {
    return path.resolve(override.trim());
  }
  const found = lookupFixed(name);
  if (found !== null) return found;
  throw new Error(
    `cannot find "${name}": no executable in /usr/bin, /usr/local/bin, or the ` +
      `node directory (${path.dirname(process.execPath)}); set NS_${name.toUpperCase()}_BIN ` +
      `to the absolute path of ${name}`,
  );
}

// One startup resolution per program, shared by every launch site so the
// same binary is used consistently. Programs that are never launched (for
// example when fixIssue runs with injected test runners) must not be
// resolved, so this is lazy and memoized.
const resolved = new Map();

export function resolveBinOnce(name) {
  if (!resolved.has(name)) {
    resolved.set(name, resolveBin(name));
  }
  return resolved.get(name);
}

// Test seam: restores the startup memoization cache so a later resolveBinOnce
// re-resolves from the current environment.
export function resetResolvedBins() {
  resolved.clear();
}

// Shared process launcher: every program this app starts goes through here so
// callers always pass an absolute path. Exported so the fixer and the
// run-one script reuse the same launch path instead of duplicating it.
export function runCapture(command, args, options = {}) {
  const { timeoutMs = 60000, cwd } = options;
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { cwd });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);

      const exitCode =
        code ?? (
          signal === "SIGINT" ? 130 :
          signal === "SIGTERM" ? 143 : 1
        );

      resolve({ exitCode, stdout, stderr, timedOut });
    });
  });
}

// Reads the HEAD commit through the shared launcher. Git is started by
// absolute path (never a bare name); a missing git fails with a clear message
// naming NS_GIT_BIN. A repo without any commit still yields null. Lives here
// so both the run-one script and the night-run loop share one helper without
// importing a script.
export async function getCurrentCommit() {
  // Resolved outside the try: a missing git must fail with the clear error
  // naming NS_GIT_BIN instead of being swallowed into null.
  const gitBin = resolveBinOnce("git");
  let result;
  try {
    result = await runCapture(gitBin, ["rev-parse", "HEAD"]);
  } catch {
    return null;
  }
  if (result.exitCode !== 0) return null;
  return result.stdout.trim();
}
