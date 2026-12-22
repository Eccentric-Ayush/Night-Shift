#!/usr/bin/env node
// Night-run loop: processes SonarQube issues forever, one scheduler cycle at
// a time. Safety rules: never push to main and never merge (both live in the
// publisher, reached only through a retained fix); every program launch goes
// through src/bins.js; git is started by absolute path only.
import { randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { getCurrentCommit, resolveBinOnce } from "../src/bins.js";
import { appendEvent, createRun, readEvents } from "../src/ledger.js";
import { worktreePrune } from "../src/fixer.js";
import { createRunId, processCycle } from "../src/scheduler.js";
import { fetchSonarIssues, loadProjectKey } from "../src/sonar-client.js";

export const DEFAULT_NS_POLL_INTERVAL_MS = 900000;
export const HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
export const BASE_BACKOFF_MS = 1000;
export const MAX_BACKOFF_MS = 60000;
// Upper bound for the backoff exponent so the doubling stays finite.
export const MAX_BACKOFF_EXPONENT = 6;

// Drops stale worktree records before the first cycle. The git binary is
// resolved through src/bins.js (NS_GIT_BIN first, then the fixed
// directories); the launch itself goes through the shared absolute-path
// launcher in src/fixer.js, exactly like every other git call.
export function createWorktreePrune(repoRoot) {
  return () => {
    resolveBinOnce("git");
    return worktreePrune(repoRoot);
  };
}

export function getNsPollIntervalMs() {
  const env = process.env.NS_POLL_INTERVAL_MS;
  if (env && env.trim() !== "") return Number(env);
  return DEFAULT_NS_POLL_INTERVAL_MS;
}

// Exponential backoff with jitter: half a capped window plus a crypto-random
// offset inside it. crypto.randomInt is the only source of randomness; the
// exponent is clamped so the doubling never grows without bound. Attempt 1
// yields a 1000ms window (500-1000ms), doubling per failed cycle up to the
// cap, mirroring the fixer's own backoff convention.
export function backoffDelayMs(attempt, { base = BASE_BACKOFF_MS, max = MAX_BACKOFF_MS } = {}) {
  const capped = Math.min(base * 2 ** Math.min(attempt - 1, MAX_BACKOFF_EXPONENT), max);
  const half = Math.ceil(capped / 2);
  return half + randomInt(0, half + 1);
}

// True when the cycle processed at least one issue. The scheduler is the
// source of truth: a cycle that reached a fix attempt, skipped an issue or
// retained a fix processed something; only an untouched cycle counts as
// "no issue processed".
function cycleProcessedSomething(runId, runsRoot, eventCountBefore) {
  const events = readEvents(runId, runsRoot);
  for (const event of events.slice(eventCountBefore)) {
    if (event.type !== "phase.changed") continue;
    if (event.from === "selected" && event.to === "fixing") return true;
    if (event.to === "skipped" || event.to === "retained") return true;
  }
  return false;
}

function writeHeartbeat(runId, runsRoot) {
  appendEvent({ type: "night-run.heartbeat", runId }, runsRoot);
}

// Sleeps until a timestamp, in bounded slices so a stop signal takes effect
// within one slice instead of after the whole wait. The injected sleep and
// clock let tests drive time without waiting for real timers.
async function sleepUntil({ until, isStopped, sleep, now }) {
  while (!isStopped()) {
    const remaining = until - now();
    if (remaining <= 0) return;
    await sleep(Math.min(remaining, 1000));
  }
}

// Waits out the poll interval after a cycle that processed no issue, writing
// a heartbeat event every 5 minutes through the existing ledger helper.
async function waitOutPoll({
  pollIntervalMs,
  heartbeatIntervalMs,
  runId,
  runsRoot,
  isStopped,
  sleep,
  now,
}) {
  const until = now() + pollIntervalMs;
  let nextHeartbeatMs = now() + heartbeatIntervalMs;
  while (!isStopped()) {
    const current = now();
    if (current >= until) return;
    await sleep(Math.min(until - current, Math.max(nextHeartbeatMs - current, 1)));
    if (isStopped()) return;
    if (now() >= nextHeartbeatMs) {
      writeHeartbeat(runId, runsRoot);
      nextHeartbeatMs = now() + heartbeatIntervalMs;
    }
  }
}

// Heartbeat after a processed cycle: issues keep flowing, so the loop still
// reports life every 5 minutes even without a poll wait in between.
function writeHeartbeatIfDue({
  runId,
  runsRoot,
  heartbeatIntervalMs,
  lastHeartbeatMs,
  markHeartbeat,
  now,
}) {
  const current = now();
  if (current - lastHeartbeatMs() < heartbeatIntervalMs) return;
  writeHeartbeat(runId, runsRoot);
  markHeartbeat(current);
}

// A failed worktree prune must never wedge the loop: the worktree fixer
// prunes again before it creates one, so a stale record cannot corrupt a run.
async function pruneWorktreesQuietly({ repoRoot, prune }) {
  try {
    const result = await prune(repoRoot);
    if (result && result.exitCode !== 0) {
      console.error(`night-run: worktree prune exited ${result.exitCode}: ${result.stderr}`);
    }
  } catch (error) {
    console.error(`night-run: worktree prune failed: ${error.message}`);
  }
}

export async function runNightLoop(options = {}) {
  const {
    runsRoot = "runs",
    sonarClient = fetchSonarIssues,
    projectKey = loadProjectKey(),
    branch = "main",
    token,
    repoRoot = process.cwd(),
    // Test seam: how the loop reads the base commit. Production reuses the
    // shared getCurrentCommit helper from src/bins.js, so every git launch
    // goes through src/bins.js (absolute path only). Tests inject a stub so
    // no real git is started.
    getCurrentCommit: getCurrentCommitImpl = getCurrentCommit,
    pollIntervalMs = getNsPollIntervalMs(),
    heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
    sleep: sleepImpl = sleep,
    // Stop seam: an AbortSignal whose abort means "finish the current ledger
    // write, then exit cleanly". runNightRun wires SIGINT/SIGTERM to it when
    // the script is launched directly.
    signal = null,
    runId = createRunId(),
    // Pruned through src/bins.js before the first cycle (see
    // createWorktreePrune). Tests inject a recording stub so no real git is
    // started.
    prune = createWorktreePrune(repoRoot),
    // Test seams for the loop's clock and per-cycle observation; production
    // uses the real clock and no observer.
    now = Date.now,
    onCycle = null,
  } = options;

  // The run is created once and every cycle shares it, so dispositions,
  // attempt counts and the heartbeat trail all live in one ledger run.
  createRun(runId, runsRoot);
  appendEvent({ type: "night-run.started", runId }, runsRoot);
  await pruneWorktreesQuietly({ repoRoot, prune });

  let stopped = false;
  let removeStopListener = null;
  if (signal) {
    const requestStop = () => {
      stopped = true;
    };
    signal.addEventListener("abort", requestStop, { once: true });
    removeStopListener = () => signal.removeEventListener("abort", requestStop);
  }

  let cycle = 0;
  let lastHeartbeatMs = now();
  try {
    while (!stopped) {
      cycle += 1;
      // The base commit is resolved at the start of every cycle, through the
      // same helper run-one.js uses (src/bins.js, absolute git path). Without
      // it the fixer fails every issue with "base commit not found", so a
      // cycle with no resolvable commit is never run: it is logged as
      // loop.error, waited out with the cycle backoff and retried. No issue is
      // ever marked failed or skipped for a missing base commit.
      let baseCommit = null;
      while (!stopped) {
        try {
          const resolved = await getCurrentCommitImpl();
          if (typeof resolved === "string" && resolved.trim() !== "") {
            baseCommit = resolved;
            break;
          }
        } catch {
          // A launch failure is treated like a missing commit.
        }
        appendEvent(
          { type: "loop.error", runId, cycle, reason: "base commit not resolvable" },
          runsRoot,
        );
        await sleepUntil({
          until: now() + backoffDelayMs(cycle),
          isStopped: () => stopped,
          sleep: sleepImpl,
          now,
        });
      }
      if (stopped) break;

      let eventCountBefore = readEvents(runId, runsRoot).length;
      try {
        // Cycles run strictly one at a time: this await is the only place a
        // cycle runs, and the next cycle cannot start until it settles.
        await processCycle(runId, runsRoot, sonarClient, projectKey, branch, token, {
          ...options,
          baseCommit,
          signal,
        });
      } catch (error) {
        appendEvent(
          { type: "cycle.failed", runId, cycle, message: error?.message ?? String(error) },
          runsRoot,
        );
        // Exponential backoff with jitter, sliced so a stop signal wakes it
        // early instead of sleeping out the whole window.
        await sleepUntil({
          until: now() + backoffDelayMs(cycle),
          isStopped: () => stopped,
          sleep: sleepImpl,
          now,
        });
        if (stopped) break;
        eventCountBefore = readEvents(runId, runsRoot).length;
        continue;
      }

      const processed = cycleProcessedSomething(runId, runsRoot, eventCountBefore);
      if (onCycle) onCycle({ cycle, processed });
      if (stopped) break;
      if (!processed) {
        // No issue was processed: wait out the poll interval, then cycle
        // again. Heartbeats land every 5 minutes during the wait through the
        // same ledger helper.
        await waitOutPoll({
          pollIntervalMs,
          heartbeatIntervalMs,
          runId,
          runsRoot,
          isStopped: () => stopped,
          sleep: sleepImpl,
          now,
        });
      }
      if (stopped) break;
      writeHeartbeatIfDue({
        runId,
        runsRoot,
        heartbeatIntervalMs,
        lastHeartbeatMs: () => lastHeartbeatMs,
        markHeartbeat: (stamp) => {
          lastHeartbeatMs = stamp;
        },
        now,
      });
    }
  } finally {
    // Clean shutdown: ledger appends are synchronous, so the write that was
    // in flight has already landed and the final event can always be written.
    if (removeStopListener) removeStopListener();
    appendEvent({ type: "night-run.stopped", runId }, runsRoot);
  }

  return { runId, cycles: cycle };
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  runNightRun().catch((error) => {
    console.error(`night-run failed: ${error.message}`);
    process.exitCode = 1;
  });
}

// Direct-launch entry: wires SIGINT/SIGTERM to the loop's stop signal. On
// either signal the loop finishes the ledger write in flight, appends the
// stop event and exits cleanly (exit code 0).
export async function runNightRun() {
  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort());
  process.on("SIGTERM", () => controller.abort());
  try {
    return await runNightLoop({ signal: controller.signal });
  } finally {
    process.removeAllListeners("SIGINT");
    process.removeAllListeners("SIGTERM");
  }
}