import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runOne } from "../scripts/run-one.js";
import { readHandoff, readState } from "../src/ledger.js";
import { branchNameForIssueKey } from "../src/fixer.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_TIRION = path.join(HERE, "..", "fixtures", "fake-tirion.mjs");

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
// first Tirion call.
async function runFix({ sonarClient, spawnTirion, checkRunners = NOOP_CHECK }) {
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