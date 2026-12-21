// Persistent per-issue dispositions (Step 4b). The file lives directly
// under runs/ (runs/dispositions.json) so it survives restarts and is shared
// by every run. Writes are atomic: temp file + rename.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export const DISPOSITIONS_FILE = "dispositions.json";
export const DISPOSITION_SCHEMA_VERSION = 1;
export const DISPOSITIONS = Object.freeze([
  "pr_open",
  "verified",
  "rejected",
  "unverified",
]);

export function dispositionsPath(runsRoot = "runs") {
  return path.join(runsRoot, DISPOSITIONS_FILE);
}

export function readDispositions(runsRoot = "runs") {
  const file = dispositionsPath(runsRoot);
  if (!existsSync(file)) return { schemaVersion: DISPOSITION_SCHEMA_VERSION, issues: {} };
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  if (!parsed || typeof parsed !== "object" || typeof parsed.issues !== "object") {
    throw new Error(`Malformed dispositions file: ${file}`);
  }
  return { schemaVersion: parsed.schemaVersion ?? DISPOSITION_SCHEMA_VERSION, issues: parsed.issues };
}

export function writeDispositions(data, runsRoot = "runs") {
  mkdirSync(runsRoot, { recursive: true });
  const contents = `${JSON.stringify(data, null, 2)}\n`;
  const tmp = `${dispositionsPath(runsRoot)}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, contents, { flag: "wx" });
    renameSync(tmp, dispositionsPath(runsRoot));
  } catch (error) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // Best-effort cleanup; the original error is the important one.
    }
    throw error;
  }
}

export function getDisposition(issueKey, runsRoot = "runs") {
  const data = readDispositions(runsRoot);
  const entry = data.issues[issueKey];
  return entry ?? null;
}

// Records a disposition, keeping any fields already stored for the issue
// (prNumber, branch, reason, ...). Returns the stored entry.
export function setDisposition(issueKey, disposition, extra = {}, runsRoot = "runs") {
  if (!DISPOSITIONS.includes(disposition)) {
    throw new Error(`Unknown disposition: ${String(disposition)}`);
  }
  const data = readDispositions(runsRoot);
  const previous = data.issues[issueKey] ?? {};
  const entry = {
    ...previous,
    ...extra,
    disposition,
    updatedAt: new Date().toISOString(),
  };
  data.schemaVersion = DISPOSITION_SCHEMA_VERSION;
  data.issues[issueKey] = entry;
  writeDispositions(data, runsRoot);
  return entry;
}
