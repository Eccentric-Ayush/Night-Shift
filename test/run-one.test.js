import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { runOne } from "../scripts/run-one.js";
import { readHandoff, readState } from "../src/ledger.js";
import { branchNameForIssueKey } from "../src/fixer.js";
import { getDisposition } from "../src/dispositions.js";
import { publishFix } from "../src/publisher.js";
import {
  FAILING_CHECK,
  FAKE_TOKEN,
  FAST_SLEEP,
  NOOP_CHECK,
  captureConsoleLog,
  createFakeGithub,
  createFakeSonar,
  fakeGitOps,
  fakeTirionSpawner,
  git,
  withFakeToken,
} from "./helpers.js";

const eligibleIssue = {
  key: "AYZ-7",
  rule: "javascript:S128",
  component: "proj:target.js",
  line: 1,
  impacts: [],
  severity: "MINOR",
  type: "CODE_SMELL",
};
const ineligibleIssue = {
  key: "AYZ-9",
  rule: "javascript:S1481",
  component: "proj:other.js",
  line: 2,
  impacts: [],
  severity: "MINOR",
  type: "CODE_SMELL",
};
const EDIT_ACTIONS = [{ kind: "edit", file: "target.js", contents: "const value = 1; // fixed\n" }];
const stubPublish = async () => ({ success: true, disposition: "verified", reason: "stubbed" });

// --- Shared setup -----------------------------------------------------------

function setupRepo() {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "run-one-repo-"));
  writeFileSync(path.join(repoRoot, "target.js"), "const value = 1;\n");
  git(["init", "-q"], repoRoot);
  git(["add", "."], repoRoot);
  git(
    ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"],
    repoRoot,
  );
  const baseCommit = git(["rev-parse", "HEAD"], repoRoot).trim();
  return { repoRoot, baseCommit };
}

// One stop for the setup every run-one test repeats: throwaway repo, run
// directory and a fake Tirion that applies the edit. The run directory is
// created here so the fake script lands under runsRoot before the first
// Tirion call, exactly as runOne's fixer expects.
function fixRun(t, { runId = "run-one-test", actions = EDIT_ACTIONS } = {}) {
  const { repoRoot, baseCommit } = setupRepo();
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const runsRoot = path.join(repoRoot, "runs");
  const fake = fakeTirionSpawner(actions, { runsRoot, runId });
  return { repoRoot, baseCommit, runsRoot, runId, spawnTirion: fake.spawn };
}

// Invokes runOne with the shared defaults: no-op checks, an instant sleep and
// a publish stub unless the caller injects the real publisher.
function runOneIn(
  { repoRoot, runsRoot, runId, baseCommit, spawnTirion },
  { sonarClient, checkRunners = NOOP_CHECK, publish = stubPublish } = {},
) {
  return runOne({
    repoRoot,
    runsRoot,
    runId,
    baseCommit,
    sonarClient,
    spawnTirion,
    checkRunners,
    sleep: FAST_SLEEP,
    publish,
  });
}

// --- Tests ------------------------------------------------------------------

test("runOne fixes the first eligible issue and prints run id, branch and outcome", async (t) => {
  const run = fixRun(t);
  const outcome = await runOneIn(run, {
    sonarClient: async () => [ineligibleIssue, eligibleIssue],
  });

  assert.equal(outcome.issue.key, "AYZ-7");
  assert.equal(outcome.branch, branchNameForIssueKey("AYZ-7"));
  assert.equal(outcome.result.success, true);

  const state = readState(run.runId, run.runsRoot);
  assert.equal(state.phase, "retained");
  const manifest = readHandoff(run.runId, run.runsRoot);
  assert.equal(manifest.issue.key, "AYZ-7");
  assert.equal(manifest.baseCommit, run.baseCommit);
  assert.equal(manifest.attempts, 1);

  // The fixer commits on the fix branch, not on the checked-out branch.
  const tipCommit = git(["rev-parse", outcome.branch], run.repoRoot).trim();
  assert.equal(outcome.result.commit, tipCommit);
});

test("runOne reports no_candidate when nothing is eligible", async (t) => {
  const run = fixRun(t, { runId: "run-one-none" });
  const outcome = await runOneIn(run, {
    sonarClient: async () => [ineligibleIssue],
  });

  assert.equal(outcome.issue, null);
  assert.equal(outcome.branch, null);
  assert.equal(outcome.result.success, false);
  assert.equal(readState(run.runId, run.runsRoot).phase, "no_candidate");
  assert.equal(existsSync(path.join(run.runsRoot, run.runId, "handoff.json")), false);
});

test("runOne prints the outcome plus run id and branch", async (t) => {
  const run = fixRun(t);
  const { logs, result: outcome } = await captureConsoleLog(() =>
    runOneIn(run, {
      sonarClient: async () => [eligibleIssue],
    }),
  );

  assert.ok(logs.some((line) => line.includes(`Run id: ${run.runId}`)));
  assert.ok(logs.some((line) => line.includes(`Branch: ${outcome.branch}`)));
  assert.ok(logs.some((line) => line.startsWith("Outcome: success")));
});

test("runOne rejects the candidate when required checks fail", async (t) => {
  const run = fixRun(t);
  const outcome = await runOneIn(run, {
    sonarClient: async () => [eligibleIssue],
    checkRunners: FAILING_CHECK,
  });

  assert.equal(outcome.result.success, false);
  assert.ok(outcome.result.reason.includes("check npm test failed"));
  assert.equal(readState(run.runId, run.runsRoot).phase, "rejected");
});

// The two publisher tests share the whole setup (temporary repo, fake Tirion,
// fake GitHub/Sonar/git clients, fake token and captured output) and differ
// only in their assertions, so they run as a table.
const publisherCases = [
  {
    name: "publishes a retained fix and prints the PR URL and disposition",
    check: ({ outcome, logs, runsRoot, github, gitOps }) => {
      const publication = outcome.publication;
      assert.equal(publication.success, true);
      assert.equal(publication.disposition, "verified");
      assert.equal(publication.prNumber, 101);
      assert.equal(github.calls.openPullRequest.length, 1, "the PR is opened exactly once");
      assert.equal(github.calls.openPullRequest[0].head, "fix/ayz-7");
      assert.equal(github.calls.openPullRequest[0].base, "main");
      assert.equal(gitOps.calls.pushFixBranch, 1);

      assert.ok(
        logs.some((line) =>
          line.includes("PR URL: https://github.com/Eccentric-Ayush/Night-Shift/pull/101"),
        ),
      );
      assert.ok(logs.some((line) => line.includes("Disposition: verified")));
      assert.equal(getDisposition("AYZ-7", runsRoot).disposition, "verified");
    },
  },
  {
    name: "never logs the GITHUB_TOKEN",
    check: ({ logs, runsRoot, runId }) => {
      for (const line of logs) {
        assert.ok(!line.includes(FAKE_TOKEN), "console output leaked the token");
      }
      const rawEvents = readFileSync(path.join(runsRoot, runId, "events.jsonl"), "utf8");
      assert.ok(!rawEvents.includes(FAKE_TOKEN), "ledger events leaked the token");
    },
  },
];

for (const { name, check } of publisherCases) {
  test(`runOne ${name}`, async (t) => {
    const run = fixRun(t);
    const github = createFakeGithub();
    const sonar = createFakeSonar([{ gate: "OK", issues: [] }]);
    const gitOps = fakeGitOps();
    const publish = (options) =>
      publishFix({ ...options, github, sonar, gitOps, projectKey: "Test_Project" });

    const { logs, result: outcome } = await withFakeToken(async () =>
      captureConsoleLog(() =>
        runOneIn(run, {
          sonarClient: async () => [eligibleIssue],
          publish,
        }),
      ),
    );

    check({
      outcome,
      logs,
      runsRoot: run.runsRoot,
      runId: run.runId,
      github,
      gitOps,
    });
  });
}

test("runOne restarts cleanly when a stale fix branch and worktree are left behind", async (t) => {
  const { repoRoot, baseCommit } = setupRepo();
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const runsRoot = path.join(repoRoot, "runs");
  const runId = "run-one-restart";
  const branch = branchNameForIssueKey("AYZ-7");
  const worktreePath = path.join(repoRoot, "worktrees", branch);

  // Simulate an interrupted run: the fix branch exists at the base commit and
  // a registered worktree still sits on it, but the ledger holds no retained
  // commit (a fresh run id). A restart must remove both, never fail.
  git(["branch", branch, baseCommit], repoRoot);
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(["worktree", "add", worktreePath, branch], repoRoot);

  const outcome = await runOne({
    repoRoot,
    runsRoot,
    baseCommit,
    sonarClient: async () => [eligibleIssue],
    runId,
    spawnTirion: async (command, args, spawnOptions = {}) => {
      writeFileSync(path.join(spawnOptions.cwd, "target.js"), "const value = 1; // fixed\n");
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
    checkRunners: NOOP_CHECK,
    sleep: FAST_SLEEP,
    publish: stubPublish,
  });

  assert.equal(outcome.result.success, true);
  assert.equal(outcome.result.reason, "retained");
  assert.equal(existsSync(worktreePath), false, "the worktree directory is gone");
  const tipCommit = git(["rev-parse", branch], repoRoot).trim();
  assert.equal(outcome.result.commit, tipCommit, "the branch was recreated with the fix");
});