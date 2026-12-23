import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export const LEDGER_SCHEMA_VERSION = 1;
export const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function sessionIdForRun(runId) {
  return `ns-${runId}`;
}

export const PHASES = Object.freeze([
  "created",
  "selected",
  "handoff_written",
  "fixing",
  "checking",
  "retained",
  "rejected",
  "skipped",
  "no_candidate",
  "selector_failed",
]);

export function runDir(runId, runsRoot = "runs") {
  assertRunId(runId);
  return path.join(runsRoot, runId);
}

export function createRun(runId, runsRoot = "runs") {
  assertRunId(runId);
  const dir = runDir(runId, runsRoot);
  mkdirSync(dir, { recursive: true });
  const timestamp = new Date().toISOString();
  const state = {
    schemaVersion: LEDGER_SCHEMA_VERSION,
    runId,
    phase: "created",
    attempts: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const persisted = writeStateAtomically(state, dir);
  appendEvent({ type: "run.created", runId }, dir);
  return persisted;
}

export function readState(runId, runsRoot = "runs") {
  const file = path.join(runDir(runId, runsRoot), "state.json");
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

export function writeStateAtomically(state, dir) {
  assertSchemaVersion(state);
  const next = { ...state, updatedAt: new Date().toISOString() };
  atomicWrite(path.join(dir, "state.json"), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function updatePhase(runId, phase, runsRoot = "runs", extra = {}) {
  const dir = runDir(runId, runsRoot);
  const current = readState(runId, runsRoot);
  if (!current) throw new Error(`No run state for ${runId}`);
  assertPhase(phase);
  const next = writeStateAtomically({ ...current, ...extra, phase }, dir);
  appendEvent({ type: "phase.changed", runId, from: current.phase, to: phase }, dir);
  return next;
}

export function writeHandoff(manifest, runsRoot = "runs") {
  assertSchemaVersion(manifest);
  assertRunId(manifest.runId);
  const dir = runDir(manifest.runId, runsRoot);
  mkdirSync(dir, { recursive: true });
  atomicWrite(path.join(dir, "handoff.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  appendEvent({ type: "handoff.written", runId: manifest.runId, issueKey: manifest.issue?.key ?? null }, dir);
  return manifest;
}

export function readHandoff(runId, runsRoot = "runs") {
  const file = path.join(runDir(runId, runsRoot), "handoff.json");
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

export function appendEvent(event, runsRootOrDir = "runs") {
  const dir = existsSync(path.join(runsRootOrDir, "state.json")) ? runsRootOrDir : runDir(event.runId, runsRootOrDir);
  const record = {
    timestamp: new Date().toISOString(),
    ...event,
  };
  appendFileSync(path.join(dir, "events.jsonl"), `${JSON.stringify(record)}\n`);
  return record;
}

export function readEvents(runId, runsRoot = "runs") {
  const file = path.join(runDir(runId, runsRoot), "events.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

function assertRunId(runId) {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
    throw new Error(`Invalid run id: ${String(runId)}`);
  }
}

function assertPhase(phase) {
  if (!PHASES.includes(phase)) {
    throw new Error(`Unknown phase: ${String(phase)}`);
  }
}

function assertSchemaVersion(value) {
  if (!value || value.schemaVersion !== LEDGER_SCHEMA_VERSION) {
    throw new Error(`Ledger records require schemaVersion ${LEDGER_SCHEMA_VERSION}`);
  }
}

function atomicWrite(file, contents) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, contents, { flag: "wx" });
    renameSync(tmp, file);
  } catch (error) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // Best-effort cleanup; the original error is the important one.
    }
    throw error;
  }
}
