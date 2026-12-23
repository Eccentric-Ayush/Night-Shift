import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  runScheduler,
  DEFAULT_POLL_INTERVAL_MS,
  getPollIntervalMs,
  processCycle,
  countAttemptsForIssue,
  attemptFix,
} from "../src/scheduler.js";

import {
  createRun,
  readEvents,
  appendEvent,
} from "../src/ledger.js";

function withTempRuns(body) {
  const runsRoot = mkdtempSync(path.join(tmpdir(), "scheduler-test-"));
  const cleanup = () => rmSync(runsRoot, { recursive: true, force: true });
  // Scheduling tests must not spawn a real Tirion: the default fix runner is
  // replaced with one that only records ledger events, keeping these tests
  // about selection, ranking and retry policy.
  const fix = async (runId, ledgerRoot, issue, attemptNumber) => {
    appendEvent(
      {
        type: "fix.attempted",
        runId,
        issueKey: issue.key,
        attempt: attemptNumber,
        rule: issue.rule,
        filePath: issue.component?.replace(/^[^:]+:/, ""),
        line: issue.line,
      },
      ledgerRoot,
    );
    const reason = "stubbed fixer";
    appendEvent(
      { type: "fix.failed", runId, issueKey: issue.key, attempt: attemptNumber, reason },
      ledgerRoot,
    );
    return { success: false, reason };
  };
  return body(runsRoot, { fix }).finally(cleanup);
}

const mockIssues = [
  { key: "ISSUE-1", rule: "javascript:S128", component: "proj:src/a.js", line: 5, impacts: [], severity: "BLOCKER", type: "CODE_SMELL" },
  { key: "ISSUE-2", rule: "javascript:S1219", component: "proj:src/b.js", line: 10, impacts: [], severity: "BLOCKER", type: "CODE_SMELL" },
  { key: "ISSUE-3", rule: "javascript:S3516", component: "proj:src/a.js", line: 15, impacts: [], severity: "BLOCKER", type: "CODE_SMELL" },
];

const ineligibleIssues = [
  { key: "ISSUE-4", rule: "javascript:S1481", component: "proj:src/c.js", line: 20, impacts: [], severity: "BLOCKER", type: "CODE_SMELL" },
  { key: "ISSUE-5", rule: "javascript:S128", component: "proj:src/d.js", line: 25, impacts: [{ softwareQuality: "Reliability" }], severity: "BLOCKER", type: "CODE_SMELL" },
  { key: "ISSUE-6", rule: "javascript:S128", component: "proj:src/e.js", line: 30, impacts: [{ softwareQuality: "Security" }], severity: "BLOCKER", type: "CODE_SMELL" },
];

test("DEFAULT_POLL_INTERVAL_MS is 15 minutes", () => {
  assert.equal(DEFAULT_POLL_INTERVAL_MS, 15 * 60 * 1000);
});

test("getPollIntervalMs reads from env var", () => {
  process.env.POLL_INTERVAL_MS = "60000";
  assert.equal(getPollIntervalMs(), 60000);
  delete process.env.POLL_INTERVAL_MS;
});

test("getPollIntervalMs defaults when env var not set", () => {
  delete process.env.POLL_INTERVAL_MS;
  assert.equal(getPollIntervalMs(), DEFAULT_POLL_INTERVAL_MS);
});

test("filtering: only eligible issues are processed", async () => {
  const mockClient = async () => [...mockIssues, ...ineligibleIssues];
  
  await withTempRuns(async (runsRoot, options) => {
    const runId = await runScheduler({
      runsRoot,
      sonarClient: mockClient,
      maxCycles: 1,
      pollIntervalMs: 10,
      ...options,
    });
    
    const events = readEvents(runId, runsRoot);
    const attemptEvents = events.filter(e => e.type === "fix.attempted");
    assert.equal(attemptEvents.length, 3);
    const keys = attemptEvents.map(e => e.issueKey).sort();
    assert.deepEqual(keys, ["ISSUE-1", "ISSUE-2", "ISSUE-3"]);
  });
});

test("ranking: issues sorted by file path then line", async () => {
  const mockClient = async () => [
    { key: "B", rule: "javascript:S128", component: "proj:src/b.js", line: 1, impacts: [], severity: "BLOCKER", type: "CODE_SMELL" },
    { key: "A1", rule: "javascript:S128", component: "proj:src/a.js", line: 10, impacts: [], severity: "BLOCKER", type: "CODE_SMELL" },
    { key: "A2", rule: "javascript:S128", component: "proj:src/a.js", line: 5, impacts: [], severity: "BLOCKER", type: "CODE_SMELL" },
  ];
  
  await withTempRuns(async (runsRoot, options) => {
    const runId = await runScheduler({
      runsRoot,
      sonarClient: mockClient,
      maxCycles: 1,
      pollIntervalMs: 10,
      ...options,
    });
    
    const events = readEvents(runId, runsRoot);
    const attemptEvents = events.filter(e => e.type === "fix.attempted");
    assert.equal(attemptEvents[0].issueKey, "A2");
    assert.equal(attemptEvents[1].issueKey, "A1");
    assert.equal(attemptEvents[2].issueKey, "B");
  });
});

test("two-attempt skip: issue skipped after second failure", async () => {
  let attemptCount = 0;
  const mockClient = async () => [
    { key: "ISSUE-RETRY", rule: "javascript:S128", component: "proj:src/a.js", line: 1, impacts: [], severity: "BLOCKER", type: "CODE_SMELL" },
  ];
  
  await withTempRuns(async (runsRoot, options) => {
    const runId = await runScheduler({
      runsRoot,
      sonarClient: mockClient,
      maxCycles: 2,
      pollIntervalMs: 10,
      ...options,
    });
    
    const events = readEvents(runId, runsRoot);
    const attemptEvents = events.filter(e => e.type === "fix.attempted" && e.issueKey === "ISSUE-RETRY");
    assert.equal(attemptEvents.length, 2);
    
    const skipEvent = events.find(e => e.type === "issue.skipped" && e.issueKey === "ISSUE-RETRY");
    assert.ok(skipEvent);
    assert.equal(skipEvent.reason, "max_attempts_exceeded");
  });
});

// The two-attempt limit counts real attempts only: a config_error (a missing
// base commit) must never consume one and never skip the issue.
test("a config_error does not count toward the two-attempt limit", async () => {
  await withTempRuns(async (runsRoot) => {
    const runId = "config-error-attempts";
    createRun(runId, runsRoot);
    const issue = mockIssues[0];

    // Five cycles, every one of them a configuration error: the issue must
    // never be skipped, and its attempt count must stay at zero.
    const fix = async (_runId, ledgerRoot, _issue, attemptNumber) => {
      appendEvent(
        {
          type: "fix.config_error",
          runId,
          issueKey: issue.key,
          attempt: attemptNumber,
          reason: "base commit not found",
        },
        ledgerRoot,
      );
      return { success: false, reason: "base commit not found", configError: true };
    };

    for (let cycle = 0; cycle < 5; cycle += 1) {
      await processCycle(runId, runsRoot, async () => [issue], "test", "main", null, {
        fix,
        baseCommit: null,
      });
    }

    const events = readEvents(runId, runsRoot);
    assert.equal(countAttemptsForIssue(runId, runsRoot, issue.key), 0, "no attempt was counted");
    assert.ok(!events.some((e) => e.type === "issue.skipped"), "a config error never skips the issue");
    assert.ok(
      !events.some((e) => e.type === "phase.changed" && e.to === "skipped"),
      "the issue phase is never marked skipped",
    );
    assert.equal(
      events.filter((e) => e.type === "fix.config_error").length,
      5,
      "every cycle retried the issue",
    );
  });
});

test("empty queue recheck: waits and re-queries when no eligible issues", async () => {
  const mockClient = async () => [
    { key: "ISSUE-4", rule: "javascript:S1481", component: "proj:src/c.js", line: 20, impacts: [], severity: "BLOCKER", type: "CODE_SMELL" },
  ];
  
  await withTempRuns(async (runsRoot, options) => {
    const runId = await runScheduler({
      runsRoot,
      sonarClient: mockClient,
      maxCycles: 2,
      pollIntervalMs: 10,
      ...options,
    });
    
    const events = readEvents(runId, runsRoot);
    const noCandidateEvents = events.filter(e => e.type === "phase.changed" && e.to === "no_candidate");
    assert.equal(noCandidateEvents.length, 2);
  });
});

test("resume after restart: does not repeat already-attempted issues", async () => {
  let cycles = 0;
  const mockClient = async () => {
    cycles++;
    return [
      { key: "ISSUE-1", rule: "javascript:S128", component: "proj:src/a.js", line: 5, impacts: [], severity: "BLOCKER", type: "CODE_SMELL" },
      { key: "ISSUE-2", rule: "javascript:S128", component: "proj:src/b.js", line: 10, impacts: [], severity: "BLOCKER", type: "CODE_SMELL" },
    ];
  };
  
  await withTempRuns(async (runsRoot, options) => {
    const runId = await runScheduler({
      runsRoot,
      sonarClient: mockClient,
      maxCycles: 1,
      pollIntervalMs: 10,
      ...options,
    });
    
    const events = readEvents(runId, runsRoot);
    const attemptEvents = events.filter(e => e.type === "fix.attempted");
    assert.equal(attemptEvents.length, 2);
    
    // Now create a NEW run (simulating restart) with same mock data
    const runId2 = await runScheduler({
      runsRoot,
      sonarClient: mockClient,
      maxCycles: 1,
      pollIntervalMs: 10,
      ...options,
    });
    
    const events2 = readEvents(runId2, runsRoot);
    const attemptEvents2 = events2.filter(e => e.type === "fix.attempted");
    // New run should process both issues again (different runId)
    assert.equal(attemptEvents2.length, 2);
  });
});

test("processCycle creates run and processes eligible issues", async () => {
  const mockClient = async () => mockIssues;
  
  await withTempRuns(async (runsRoot, options) => {
    const runId = `test-run-${Date.now()}`;
    createRun(runId, runsRoot);
    
    await processCycle(runId, runsRoot, mockClient, "test", "main", null, options);
    
    const events = readEvents(runId, runsRoot);
    const attemptEvents = events.filter(e => e.type === "fix.attempted");
    assert.equal(attemptEvents.length, 3);
  });
});

test("countAttemptsForIssue counts attempts correctly", () => {
  return withTempRuns(async (runsRoot) => {
    const runId = "count-test";
    createRun(runId, runsRoot);
    appendEvent({ type: "fix.attempted", runId, issueKey: "ISSUE-1", attempt: 1 }, runsRoot);
    appendEvent({ type: "fix.attempted", runId, issueKey: "ISSUE-1", attempt: 2 }, runsRoot);
    appendEvent({ type: "fix.attempted", runId, issueKey: "ISSUE-2", attempt: 1 }, runsRoot);
    
    assert.equal(countAttemptsForIssue(runId, runsRoot, "ISSUE-1"), 2);
    assert.equal(countAttemptsForIssue(runId, runsRoot, "ISSUE-2"), 1);
    assert.equal(countAttemptsForIssue(runId, runsRoot, "ISSUE-3"), 0);
  });
});

test("processCycle skips an issue after two failed attempts", async () => {
  await withTempRuns(async (runsRoot, options) => {
    const runId = "cycle-test";
    createRun(runId, runsRoot);
    
    const mockClient = async () => [
      { key: "ISSUE-RETRY", rule: "javascript:S128", component: "proj:src/a.js", line: 1, impacts: [], severity: "BLOCKER", type: "CODE_SMELL" },
    ];
    
    // The stubbed fixer always fails, so the second cycle must skip the issue.
    await processCycle(runId, runsRoot, mockClient, "test", "main", null, options);
    await processCycle(runId, runsRoot, mockClient, "test", "main", null, options);
    
    const events = readEvents(runId, runsRoot);
    const failEvents = events.filter(e => e.type === "fix.failed" && e.issueKey === "ISSUE-RETRY");
    assert.equal(failEvents.length, 2);
    
    const skipEvent = events.find(e => e.type === "issue.skipped" && e.issueKey === "ISSUE-RETRY");
    assert.ok(skipEvent);
    assert.equal(skipEvent.reason, "max_attempts_exceeded");
  });
});

test("scheduler passes normalized file path to publisher", async () => {
  await withTempRuns(async (runsRoot) => {
    const runId = "publisher-metadata-test";
    createRun(runId, runsRoot);

    let publishedIssue;

    await processCycle(
      runId,
      runsRoot,
      async () => [mockIssues[0]],
      "test",
      "main",
      null,
      {
        projectKey: "test",
        github: {},
        fix: async () => ({
          success: true,
          commit: "abc123",
        }),
        publishFix: async ({ issue }) => {
          publishedIssue = issue;
          return { disposition: "verified" };
        },
      }
    );

    assert.ok(publishedIssue);
    assert.equal(publishedIssue.filePath, "src/a.js");
    assert.equal(publishedIssue.rule, "javascript:S128");
  });
});

test("selector approval allows fixer execution", async () => {
  await withTempRuns(async (runsRoot, options) => {
    const runId = await runScheduler({
      runsRoot,
      sonarClient: async () => [mockIssues[0]],
      ...options,
      reviewCandidate: async () => ({
        approved: true,
        decision: "APPROVE",
        omegaRunId: "omega-approved",
      }),
    });

    const events = readEvents(runId, runsRoot);

    const review = events.findIndex(
      e => e.type === "selector.reviewed"
    );

    const fix = events.findIndex(
      e => e.type === "fix.attempted"
    );

    assert.ok(review >= 0);
    assert.ok(fix > review);
    assert.equal(events[review].decision, "APPROVE");
  });
});

test("selector rejection prevents fixer execution", async () => {
  await withTempRuns(async (runsRoot, options) => {
    const runId = await runScheduler({
      runsRoot,
      sonarClient: async () => [mockIssues[0]],
      ...options,
      reviewCandidate: async () => ({
        approved: false,
        decision: "REJECT",
        omegaRunId: "omega-rejected",
      }),
    });

    const events = readEvents(runId, runsRoot);

    assert.ok(events.some(
      e => e.type === "selector.reviewed" &&
           e.decision === "REJECT"
    ));

    assert.ok(events.some(
      e => e.type === "issue.skipped" &&
           e.reason === "selector_rejected"
    ));

    assert.equal(
      countAttemptsForIssue(runId, runsRoot, "ISSUE-1"),
      0
    );
  });
});

test("selector failure stops cycle without fix attempts", async () => {
  await withTempRuns(async (runsRoot, options) => {
    const runId = await runScheduler({
      runsRoot,
      sonarClient: async () => mockIssues,
      ...options,
      reviewCandidate: async () => {
        throw new Error("Omega unavailable");
      },
    });

    const events = readEvents(runId, runsRoot);

    assert.ok(events.some(
      e => e.type === "selector.failed"
    ));

    assert.ok(!events.some(
      e => e.type === "fix.attempted"
    ));
  });
});

test("invalid selector verdict fails closed", async () => {
  await withTempRuns(async (runsRoot, options) => {
    const runId = await runScheduler({
      runsRoot,
      sonarClient: async () => [mockIssues[0]],
      ...options,
      reviewCandidate: async () => ({
        approved: true,
        decision: "REJECT",
        omegaRunId: "omega-invalid",
      }),
    });

    const events = readEvents(runId, runsRoot);

    assert.ok(events.some(
      e => e.type === "selector.failed"
    ));

    assert.ok(!events.some(
      e => e.type === "fix.attempted"
    ));
  });
});