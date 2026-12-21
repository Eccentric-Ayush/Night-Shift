import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runOne } from "../scripts/run-one.js";
import { readHandoff, readState } from "../src/ledger.js";
import { branchNameForIssueKey } from "../src/fixer.js";
import { getDisposition } from "../src/dispositions.js";
import { publishFix } from "../src/publisher.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_TIRION = path.join(HERE, "..", "fixtures", "fake-tirion.mjs");
const FAKE_TOKEN = "ghp_test_token_never_leaks_123";

const NOOP_CHECK = Object.freeze({
  "npm test": async () => ({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false }),
});
const FAILING_CHECK = Object.freeze({
  "npm test": async () => ({ exitCode: 1, stdout: "failing test", stderr: "", timedOut: false }),
});
const FAST_SLEEP = async () => {};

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

// --- Fake publisher clients ------------------------------------------------

// Records every call so tests can assert the PR was opened exactly once and
// that no secret leaked. Mirrors the publisher test fakes.
function createFakeGithub() {
  const calls = { findOpenPrByHead: [], openPullRequest: [], closePullRequest: [] };
  const state = { openPrs: [], nextNumber: 101 };
  return {
    calls,
    async findOpenPrByHead(branch) {
      calls.findOpenPrByHead.push(branch);
      return state.openPrs.find((pr) => pr.head === branch) ?? null;
    },
    async openPullRequest({ title, body, head, base }) {
      calls.openPullRequest.push({ title, body, head, base });
      const pr = { number: state.nextNumber++, head, title, body, base };
      state.openPrs.push(pr);
      return pr;
    },
    async commentOnIssue() {
      return { id: 1 };
    },
    async closePullRequest(prNumber) {
      calls.closePullRequest.push(prNumber);
      return null;
    },
  };
}

// A scripted Sonar client: each entry is one polling round. "missing" means
// the PR analysis does not exist yet (gate status null).
function createFakeSonar(script) {
  const calls = { gate: 0 };
  return {
    calls,
    async projectGateStatus(projectKey, prNumber) {
      calls.gate += 1;
      const entry = script[Math.min(calls.gate - 1, script.length - 1)];
      return entry.gate;
    },
    async openIssues(projectKey, prNumber) {
      const entry = script[Math.min(calls.gate - 1, script.length - 1)];
      return entry.issues ?? [];
    },
  };
}

// Git operations are faked so the publisher tests never push to a remote.
function fakeGitOps() {
  const calls = { pushFixBranch: 0, deleteRemoteBranch: 0 };
  return {
    calls,
    async remoteBranchExists() {
      return false;
    },
    async pushFixBranch() {
      calls.pushFixBranch += 1;
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
    async deleteRemoteBranch() {
      calls.deleteRemoteBranch += 1;
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  };
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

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

// Runs one fix through runOne inside a throwaway repo; the run directory is
// created by runOne itself, so the fake script lands under runsRoot before the
// first Tirion call. The default publish stub keeps the existing tests free
// of any GitHub side effect; tests that exercise the publisher pass their own
// publish implementation.
async function runFix({
  sonarClient,
  spawnTirion,
  checkRunners = NOOP_CHECK,
  publish = async () => ({ success: true, disposition: "verified", reason: "stubbed" }),
}) {
  const { repoRoot, baseCommit } = setupRepo();
  const runsRoot = path.join(repoRoot, "runs");
  const runId = "run-one-test";
  const actions = [{ kind: "edit", file: "target.js", contents: "const value = 1; // fixed\n" }];
  // runOne's fixer resolves runsRoot relative to repoRoot and creates the run
  // directory before the first Tirion call, so the script file is written
  // there up front.
  const runDir = path.join(repoRoot, runsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  const scriptFile = path.join(runDir, "fake-script.json");
  writeFileSync(scriptFile, JSON.stringify(actions));
  const outcome = await runOne({
    repoRoot,
    runsRoot,
    baseCommit,
    sonarClient,
    runId,
    spawnTirion: (command, args, spawnOptions = {}) => {
      const result = spawnSync(process.execPath, [FAKE_TIRION, ...args], {
        cwd: spawnOptions.cwd,
        encoding: "utf8",
        env: { ...process.env, FAKE_TIRION_SCRIPT: scriptFile },
      });
      return {
        exitCode: result.status ?? 1,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        timedOut: false,
      };
    },
    checkRunners,
    sleep: FAST_SLEEP,
    publish,
  });
  return { outcome, repoRoot, runsRoot, runId, baseCommit };
}

test("runOne fixes the first eligible issue and prints run id, branch and outcome", async (t) => {
  const { outcome, repoRoot, runsRoot, runId, baseCommit } = await runFix({
    sonarClient: async () => [ineligibleIssue, eligibleIssue],
  });
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));

  assert.equal(outcome.issue.key, "AYZ-7");
  assert.equal(outcome.branch, branchNameForIssueKey("AYZ-7"));
  assert.equal(outcome.result.success, true);

  const state = readState(runId, runsRoot);
  assert.equal(state.phase, "retained");
  const manifest = readHandoff(runId, runsRoot);
  assert.equal(manifest.issue.key, "AYZ-7");
  assert.equal(manifest.baseCommit, baseCommit);
  assert.equal(manifest.attempts, 1);

  // The fixer commits on the fix branch, not on the checked-out branch.
  const tipCommit = git(["rev-parse", outcome.branch], repoRoot).trim();
  assert.equal(outcome.result.commit, tipCommit);
});

test("runOne reports no_candidate when nothing is eligible", async (t) => {
  const { repoRoot, baseCommit } = setupRepo();
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const runsRoot = path.join(repoRoot, "runs");
  const runId = "run-one-none";

  const outcome = await runOne({
    repoRoot,
    runsRoot,
    baseCommit,
    sonarClient: async () => [ineligibleIssue],
    runId,
    checkRunners: NOOP_CHECK,
    sleep: FAST_SLEEP,
  });

  assert.equal(outcome.issue, null);
  assert.equal(outcome.branch, null);
  assert.equal(outcome.result.success, false);
  assert.equal(readState(runId, runsRoot).phase, "no_candidate");
  assert.equal(existsSync(path.join(runsRoot, runId, "handoff.json")), false);
});

test("runOne prints the outcome plus run id and branch", async (t) => {
  const logs = [];
  const originalLog = console.log;
  console.log = (line) => logs.push(line);
  let fix;
  try {
    fix = await runFix({
      sonarClient: async () => [eligibleIssue],
    });
  } finally {
    console.log = originalLog;
    t.after(() => rmSync(fix.repoRoot, { recursive: true, force: true }));
  }

  assert.ok(logs.some((line) => line.includes(`Run id: ${fix.runId}`)));
  assert.ok(logs.some((line) => line.includes(`Branch: ${fix.outcome.branch}`)));
  assert.ok(logs.some((line) => line.startsWith("Outcome: success")));
});

test("runOne rejects the candidate when required checks fail", async (t) => {
  const { outcome, repoRoot, runsRoot, runId } = await runFix({
    sonarClient: async () => [eligibleIssue],
    checkRunners: FAILING_CHECK,
  });
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));

  assert.equal(outcome.result.success, false);
  assert.ok(outcome.result.reason.includes("check npm test failed"));
  assert.equal(readState(runId, runsRoot).phase, "rejected");
});

test("runOne publishes a retained fix and prints the PR URL and disposition", async (t) => {
  const github = createFakeGithub();
  const sonar = createFakeSonar([{ gate: "OK", issues: [] }]);
  const gitOps = fakeGitOps();
  // publishFix requires GITHUB_TOKEN; the test sets it explicitly and
  // restores the previous value afterwards.
  const savedToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = FAKE_TOKEN;
  const logs = [];
  const originalLog = console.log;
  console.log = (line) => logs.push(line);
  let fix;
  try {
    fix = await runFix({
      sonarClient: async () => [eligibleIssue],
      publish: (options) =>
        publishFix({ ...options, github, sonar, gitOps, projectKey: "Test_Project" }),
    });
  } finally {
    console.log = originalLog;
    if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = savedToken;
    t.after(() => rmSync(fix.repoRoot, { recursive: true, force: true }));
  }

  const publication = fix.outcome.publication;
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
  assert.equal(getDisposition("AYZ-7", fix.runsRoot).disposition, "verified");
});

test("runOne never logs the GITHUB_TOKEN", async (t) => {
  const github = createFakeGithub();
  const sonar = createFakeSonar([{ gate: "OK", issues: [] }]);
  const gitOps = fakeGitOps();
  const savedToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = FAKE_TOKEN;
  const logs = [];
  const originalLog = console.log;
  console.log = (line) => logs.push(line);
  let fix;
  try {
    fix = await runFix({
      sonarClient: async () => [eligibleIssue],
      publish: (options) =>
        publishFix({ ...options, github, sonar, gitOps, projectKey: "Test_Project" }),
    });
  } finally {
    console.log = originalLog;
    if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = savedToken;
    t.after(() => rmSync(fix.repoRoot, { recursive: true, force: true }));
  }

  for (const line of logs) {
    assert.ok(!line.includes(FAKE_TOKEN), "console output leaked the token");
  }
  const rawEvents = readFileSync(path.join(fix.runsRoot, fix.runId, "events.jsonl"), "utf8");
  assert.ok(!rawEvents.includes(FAKE_TOKEN), "ledger events leaked the token");
});

test("runOne restarts cleanly when a stale fix branch and worktree are left behind", async (t) => {
  const { repoRoot, baseCommit } = setupRepo();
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
    spawnTirion: (command, args, spawnOptions = {}) => {
      writeFileSync(path.join(spawnOptions.cwd, "target.js"), "const value = 1; // fixed\n");
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
    checkRunners: NOOP_CHECK,
    sleep: FAST_SLEEP,
    publish: async () => ({ success: true, disposition: "verified", reason: "stubbed" }),
  });
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));

  assert.equal(outcome.result.success, true);
  assert.equal(outcome.result.reason, "retained");
  assert.equal(existsSync(worktreePath), false, "the worktree directory is gone");
  const tipCommit = git(["rev-parse", branch], repoRoot).trim();
  assert.equal(outcome.result.commit, tipCommit, "the branch was recreated with the fix");
});