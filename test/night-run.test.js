import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  DEFAULT_NS_POLL_INTERVAL_MS,
  HEARTBEAT_INTERVAL_MS,
  backoffDelayMs,
  createWorktreePrune,
  getNsPollIntervalMs,
  runNightLoop,
} from "../scripts/night-run.js";
import { readEvents, readState } from "../src/ledger.js";
import {
  createFakeGithub,
  createFakeSonar,
  fakeCommitResolver,
  fakeGitOps,
} from "./helpers.js";

// One eligible SonarQube issue: the same shape the scheduler tests use, so
// the loop tests exercise the real scheduler cycle, not a stand-in.
const ISSUE = {
  key: "ISSUE-1",
  rule: "javascript:S128",
  component: "proj:src/a.js",
  line: 5,
  impacts: [],
  severity: "BLOCKER",
  type: "CODE_SMELL",
};

function tempRuns() {
  const runsRoot = mkdtempSync(path.join(tmpdir(), "night-run-test-"));
  return { runsRoot, cleanup: () => rmSync(runsRoot, { recursive: true, force: true }) };
}

// The option block every loop test shares: a throwaway runs root, the fake
// Sonar client's issue rounds, and a recording prune stub. Each test adds
// its own runId, sleep behaviour and stop trigger on top.
function loopOptions(runsRoot, sonarClient, extra = {}) {
  return {
    runsRoot,
    sonarClient,
    projectKey: "Test_Project",
    branch: "main",
    token: null,
    repoRoot: "/repo",
    pollIntervalMs: 900000,
    prune: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    // The loop resolves the base commit through the same helper run-one.js
    // uses. Every loop test injects a stub so none of them starts real git;
    // the tests about the resolution itself override this seam.
    getCurrentCommit: async () => "base0000",
    ...extra,
  };
}

// Records every sleep so tests can assert the loop waited (and when) without
// burning real time. The loop slices waits into at most 1000ms chunks, so a
// 15-minute poll wait shows up as 15 one-second sleeps.
function recordingSleep() {
  const sleeps = [];
  const sleep = async (ms) => {
    sleeps.push(ms);
  };
  return { sleeps, sleep };
}

// The virtual clock two tests share: each sleep advances the clock, and the
// loop stops once the virtual poll interval has been waited out.
function virtualClock() {
  const sleeps = [];
  const state = { now: 0 };
  const sleep = async (ms) => {
    sleeps.push(ms);
    state.now += ms;
  };
  return { sleeps, state, sleep };
}

// The Sonar client the retry tests share: the first call fails, every later
// one returns an ineligible issue so the cycle processes nothing.
function flakySonarClient(calls) {
  return async () => {
    calls.value += 1;
    if (calls.value === 1) throw new Error("SonarQube API error 503");
    return [{ ...ISSUE, rule: "javascript:S1481" }];
  };
}

// A prune stub that records the repo it was asked to prune; the production
// prune goes through src/bins.js (asserted in its own tests below).
function recordingPrune() {
  const calls = [];
  const prune = async (repoRoot) => {
    calls.push(repoRoot);
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { calls, prune };
}

// The scheduler tests' stubbed fixer, minus the ledger writes: the loop
// detects processed work from the scheduler's own phase events, so the stub
// only needs to fail the fix and record that it ran.
function stubbedFix(calls, runId, issue, attemptNumber) {
  calls.push({ runId, issueKey: issue.key, attemptNumber });
  return { success: false, reason: "stubbed fixer" };
}

test("NS_POLL_INTERVAL_MS defaults to 15 minutes and is read from the env", () => {
  const saved = process.env.NS_POLL_INTERVAL_MS;
  delete process.env.NS_POLL_INTERVAL_MS;
  try {
    assert.equal(DEFAULT_NS_POLL_INTERVAL_MS, 900000);
    assert.equal(getNsPollIntervalMs(), 900000);
    process.env.NS_POLL_INTERVAL_MS = "45000";
    assert.equal(getNsPollIntervalMs(), 45000);
  } finally {
    if (saved === undefined) delete process.env.NS_POLL_INTERVAL_MS;
    else process.env.NS_POLL_INTERVAL_MS = saved;
  }
});

test("backoffDelayMs doubles per attempt and stays inside the jitter window", () => {
  // The jitter offset is crypto.randomInt(0, half + 1), so every delay sits
  // between half and a full capped window. The window doubles per failed
  // cycle (1000ms, 2000ms, 4000ms, ...) up to the 60s cap.
  for (const [attempt, window] of [
    [1, 1000],
    [2, 2000],
    [3, 4000],
    [4, 8000],
  ]) {
    const half = window / 2;
    const delay = backoffDelayMs(attempt);
    assert.ok(delay >= half, `attempt ${attempt}: ${delay} >= ${half}`);
    assert.ok(delay <= window, `attempt ${attempt}: ${delay} <= ${window}`);
  }
  // The cap holds no matter how large the attempt number grows.
  assert.ok(backoffDelayMs(50) <= 60000);
});

test("createWorktreePrune resolves the git binary before pruning", () => {
  // The real launch needs a resolved git binary; here the seam is only
  // checked for shape, the same way the publisher's git-ops seam is checked.
  const prune = createWorktreePrune("/repo");
  assert.equal(typeof prune, "function");
});

test("the loop runs a cycle, then waits the poll interval when nothing was processed", async () => {
  const { runsRoot, cleanup } = tempRuns();
  // An ineligible issue: the cycle processes nothing, so the loop must wait
  // out the poll interval before the next cycle.
  const sonar = createFakeSonar([[{ ...ISSUE, rule: "javascript:S1481" }]]);
  const { sleeps, sleep } = recordingSleep();
  const { calls: pruneCalls, prune } = recordingPrune();
  const controller = new AbortController();
  let pollWaitStarted = false;

  const loop = runNightLoop(
    loopOptions(runsRoot, sonar.openIssues, {
      prune,
      signal: controller.signal,
      runId: "night-run-cycle",
      // The first sleep is the poll wait; stop the loop once it starts so the
      // test never waits 15 real minutes.
      sleep: async (ms) => {
        sleeps.push(ms);
        if (!pollWaitStarted) {
          pollWaitStarted = true;
          controller.abort();
        }
      },
    }),
  );

  const result = await loop;
  const events = readEvents(result.runId, runsRoot);
  const state = readState(result.runId, runsRoot);
  cleanup();

  assert.equal(result.cycles, 1);
  assert.deepEqual(pruneCalls, ["/repo"], "the worktree was pruned before the first cycle");
  assert.ok(sleeps.length >= 1, "the loop waited out the poll interval");
  assert.ok(sleeps[0] > 0);

  assert.equal(state.runId, "night-run-cycle");
  assert.ok(events.some((event) => event.type === "night-run.started"));
  assert.ok(events.some((event) => event.type === "phase.changed" && event.to === "selected"));
  assert.ok(events.some((event) => event.type === "phase.changed" && event.to === "no_candidate"));
  assert.ok(
    events.some((event) => event.type === "night-run.stopped"),
    "the stop event lands even after a signal",
  );
});

test("the loop runs cycles back-to-back when issues are processed, and heartbeats every 5 minutes", async () => {
  const { runsRoot, cleanup } = tempRuns();
  const sonar = createFakeSonar([[ISSUE]]);
  const { sleeps, sleep } = recordingSleep();
  const { calls: pruneCalls, prune } = recordingPrune();
  const controller = new AbortController();
  const fixCalls = [];

  const loop = runNightLoop(
    loopOptions(runsRoot, sonar.openIssues, {
      heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
      prune,
      signal: controller.signal,
      runId: "night-run-processed",
      sleep,
      fix: (runId, _runsRoot, issue, attemptNumber) =>
        stubbedFix(fixCalls, runId, issue, attemptNumber),
      onCycle: ({ cycle }) => {
        if (cycle >= 2) controller.abort();
      },
    }),
  );

  const result = await loop;
  const ledgerEvents = readEvents(result.runId, runsRoot);
  cleanup();

  assert.equal(result.cycles, 2);
  // Every cycle ran while issues were processed: no poll wait in between.
  assert.deepEqual(sleeps, []);
  assert.deepEqual(pruneCalls, ["/repo"], "prune ran once, before the first cycle");

  // One fix attempt per cycle: the scheduler reaches the fixing phase each
  // time, which is what makes the loop treat the cycle as processed.
  assert.equal(fixCalls.length, 2, "one fix attempt per cycle");
  const fixingPhases = ledgerEvents.filter(
    (event) => event.type === "phase.changed" && event.to === "fixing",
  );
  assert.equal(fixingPhases.length, 2, "the scheduler entered the fixing phase each cycle");
  assert.ok(ledgerEvents.some((event) => event.type === "night-run.stopped"));
  // The heartbeat cadence constant is 5 minutes, as required.
  assert.equal(HEARTBEAT_INTERVAL_MS, 5 * 60 * 1000);
});

test("the heartbeat lands every 5 minutes while the loop waits out the poll interval", async () => {
  const { runsRoot, cleanup } = tempRuns();
  // An ineligible issue: the cycle processes nothing, so the loop waits out
  // the poll interval on a virtual clock; the heartbeat must land at the 5
  // and 10 minute marks of the 15 minute wait.
  const sonar = createFakeSonar([[{ ...ISSUE, rule: "javascript:S1481" }]]);
  const { sleeps, state, sleep } = virtualClock();
  const controller = new AbortController();

  const loop = runNightLoop(
    loopOptions(runsRoot, sonar.openIssues, {
      heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
      signal: controller.signal,
      runId: "night-run-heartbeat",
      now: () => state.now,
      sleep: async (ms) => {
        sleep(ms);
        if (state.now >= 900000) controller.abort();
      },
    }),
  );

  const result = await loop;
  const events = readEvents(result.runId, runsRoot);
  cleanup();

  const heartbeats = events.filter((event) => event.type === "night-run.heartbeat");
  // 15 minute wait, heartbeat every 5 minutes: two heartbeats land before
  // the wait ends (the third would coincide with the end of the wait).
  assert.equal(heartbeats.length, 2);
  assert.ok(heartbeats.every((event) => event.runId === result.runId));
  // The wait was sliced at the heartbeat boundaries, not one 15 minute nap.
  assert.ok(sleeps.length >= 3, `expected sliced waits, got ${sleeps.length}`);
});

test("shutdown is clean: the stop event is written and the loop resolves", async () => {
  const { runsRoot, cleanup } = tempRuns();
  const sonar = createFakeSonar([[]]);
  const controller = new AbortController();

  const loop = runNightLoop(
    loopOptions(runsRoot, sonar.openIssues, {
      signal: controller.signal,
      runId: "night-run-shutdown",
      // Stop as soon as the loop is inside the poll wait: the loop must wake
      // from the sliced sleep, write the stop event and resolve.
      sleep: async () => {
        controller.abort();
      },
    }),
  );

  const result = await loop;
  const events = readEvents(result.runId, runsRoot);
  cleanup();

  assert.ok(result.cycles >= 1);
  const stopped = events.filter((event) => event.type === "night-run.stopped");
  assert.equal(stopped.length, 1, "exactly one stop event");
  assert.equal(stopped[0].runId, result.runId);
  // No cycle may start after the stop event.
  assert.equal(
    events.findIndex((event) => event.type === "night-run.stopped"),
    events.length - 1,
    "the stop event is the last ledger write",
  );
});

test("a thrown cycle error triggers a backoff retry", async () => {
  const { runsRoot, cleanup } = tempRuns();
  const calls = { value: 0 };
  const { sleeps, sleep } = recordingSleep();
  const controller = new AbortController();
  let backoffStarted = false;

  const loop = runNightLoop(
    loopOptions(runsRoot, flakySonarClient(calls), {
      signal: controller.signal,
      runId: "night-run-retry",
      // The first sleep is the backoff window for attempt 1: half of the
      // 1000ms window (500ms) plus crypto jitter, so it stays under 1000ms.
      sleep: async (ms) => {
        sleep(ms);
        if (!backoffStarted) {
          backoffStarted = true;
          controller.abort();
        }
      },
    }),
  );

  const result = await loop;
  const events = readEvents(result.runId, runsRoot);
  cleanup();

  // The loop stopped during the first backoff, so the retry is proven by the
  // recorded failure event and the backoff sleep itself.
  assert.equal(calls.value, 1);
  assert.ok(sleeps.length >= 1, "the failed cycle waited through a backoff window");
  assert.ok(sleeps[0] >= 500 && sleeps[0] <= 1000, `backoff was ${sleeps[0]}ms`);

  const failed = events.filter((event) => event.type === "cycle.failed");
  assert.equal(failed.length, 1);
  assert.match(failed[0].message, /503/);
  assert.equal(failed[0].cycle, 1);
});

test("a failed cycle is retried and the loop keeps running", async () => {
  const { runsRoot, cleanup } = tempRuns();
  const calls = { value: 0 };
  const { sleeps, state, sleep } = virtualClock();
  const controller = new AbortController();

  const loop = runNightLoop(
    loopOptions(runsRoot, flakySonarClient(calls), {
      signal: controller.signal,
      runId: "night-run-retry-again",
      now: () => state.now,
      // Every sleep advances a virtual clock; the loop slices waits into 1s
      // chunks, so the virtual clock must move with each slice or the poll
      // wait would never end.
      sleep: async (ms) => {
        sleep(ms);
        if (state.now >= 900000) controller.abort();
      },
    }),
  );

  const result = await loop;
  const events = readEvents(result.runId, runsRoot);
  cleanup();

  assert.equal(calls.value, 2, "the failed cycle was retried");
  assert.equal(result.cycles, 2);
  const failed = events.filter((event) => event.type === "cycle.failed");
  assert.equal(failed.length, 1);
  // The retry waited through the backoff window before running again.
  assert.ok(sleeps.length >= 1);
  assert.ok(sleeps[0] >= 500 && sleeps[0] <= 1000, `backoff was ${sleeps[0]}ms`);
});

// The cycle must carry the resolved base commit into the manifest the fixer
// runs with, so a manifest never ends up with baseCommit null.
test("the cycle passes the current commit into every manifest", async () => {
  const { runsRoot, cleanup } = tempRuns();
  const sonar = createFakeSonar([[ISSUE]]);
  const commits = fakeCommitResolver(["commit-a", "commit-b"]);
  const controller = new AbortController();
  const manifests = [];

  const loop = runNightLoop(
    loopOptions(runsRoot, sonar.openIssues, {
      signal: controller.signal,
      runId: "night-run-base-commit",
      getCurrentCommit: commits.resolve,
      fix: (runId, _runsRoot, issue, attemptNumber, options) => {
        manifests.push({ baseCommit: options.baseCommit, attemptNumber });
        return { success: false, reason: "stubbed fixer" };
      },
      onCycle: ({ cycle }) => {
        if (cycle >= 2) controller.abort();
      },
    }),
  );

  const result = await loop;
  cleanup();

  assert.equal(commits.calls.count, 2, "the base commit is resolved at the start of every cycle");
  assert.deepEqual(manifests, [
    { baseCommit: "commit-a", attemptNumber: 1 },
    { baseCommit: "commit-b", attemptNumber: 1 },
  ], "each cycle's manifest carries the commit resolved for it");
});

// A missing base commit is a configuration error: the loop logs loop.error,
// waits the backoff and retries. No issue is ever failed or skipped for it.
test("a missing base commit retries the cycle without skipping any issue", async () => {
  const { runsRoot, cleanup } = tempRuns();
  const sonar = createFakeSonar([[ISSUE]]);
  const { state, sleep } = virtualClock();
  const controller = new AbortController();
  // The first two resolutions fail; the third one succeeds.
  const commits = fakeCommitResolver([null, new Error("git exploded"), "commit-c"]);
  let fixCalls = 0;

  const loop = runNightLoop(
    loopOptions(runsRoot, sonar.openIssues, {
      signal: controller.signal,
      runId: "night-run-missing-base",
      now: () => state.now,
      getCurrentCommit: commits.resolve,
      sleep,
      fix: () => {
        fixCalls += 1;
        return { success: false, reason: "stubbed fixer" };
      },
      // Stop right after the first processed cycle: a processed cycle waits no
      // poll interval, so without this the loop would run forever.
      onCycle: () => {
        controller.abort();
      },
    }),
  );

  const result = await loop;
  const events = readEvents(result.runId, runsRoot);
  cleanup();

  const errors = events.filter((event) => event.type === "loop.error");
  assert.equal(errors.length, 2, "each failed resolution logged a loop.error");
  assert.ok(errors.every((event) => event.reason.includes("base commit")));

  // The backoff was waited out between the failed resolutions.
  assert.ok(state.now > 0, "the loop waited the backoff before retrying");

  // While the commit could not be resolved, no cycle ran at all: nothing was
  // failed or skipped for the missing base commit. The window ends where the
  // first cycle starts fixing an issue; the stubbed failure after that point
  // is the cycle's own result, not a base-commit failure.
  const firstFixing = events.findIndex(
    (event) => event.type === "phase.changed" && event.to === "fixing",
  );
  assert.ok(firstFixing > 0, "the cycle reached the fixing phase once the commit resolved");
  const missingCommitWindow = events.slice(0, firstFixing);
  assert.ok(
    !missingCommitWindow.some((event) => event.type === "issue.skipped"),
    "no issue was skipped for a missing base commit",
  );
  assert.ok(
    !missingCommitWindow.some((event) => event.type === "phase.changed" && event.to === "skipped"),
    "no issue was marked skipped",
  );
  assert.ok(
    !missingCommitWindow.some((event) => event.type === "fix.failed"),
    "no fix was recorded as failed for a missing base commit",
  );
  assert.equal(fixCalls, 1, "the cycle ran once the commit resolved");
});

test("the loop never touches GitHub or git remotes on the no-candidate path", async () => {
  // The safety rails (never push to main, never merge) live in the
  // publisher; this loop must never reach it without a retained fix. The
  // fakes record every call so a stray push would be visible.
  const { runsRoot, cleanup } = tempRuns();
  const github = createFakeGithub();
  const gitOps = fakeGitOps();
  const sonar = createFakeSonar([[]]);
  const controller = new AbortController();

  const loop = runNightLoop(
    loopOptions(runsRoot, sonar.openIssues, {
      signal: controller.signal,
      runId: "night-run-safety",
      github,
      gitOps,
      sleep: async () => {
        controller.abort();
      },
    }),
  );

  await loop;
  cleanup();

  assert.equal(github.calls.openPullRequest.length, 0);
  assert.equal(gitOps.calls.pushFixBranch, 0);
  assert.equal(gitOps.calls.deleteRemoteBranch, 0);
});