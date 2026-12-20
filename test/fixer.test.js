import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_FALLBACK_MODELS,
  DEFAULT_TIRION_MODEL,
  DEFAULT_TIRION_PROFILE,
  DEFAULT_TIRION_TIMEOUT_SECONDS,
  TIMEOUT_EXIT_CODE,
  branchNameForIssueKey,
  buildPromptText,
  buildTirionArgs,
  classifyTirionResult,
  fixIssue,
  loadFixerConfig,
} from "../src/fixer.js";

import { createRun, readEvents, readState } from "../src/ledger.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_TIRION = path.join(HERE, "..", "fixtures", "fake-tirion.mjs");

const NOOP_CHECK = Object.freeze({
  "npm test": async () => ({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false }),
});
const FAILING_CHECK = Object.freeze({
  "npm test": async () => ({ exitCode: 1, stdout: "failing test", stderr: "", timedOut: false }),
});

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function setupRepo(t) {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "fixer-repo-"));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "fixer-test",
    GIT_AUTHOR_EMAIL: "fixer-test@example.com",
    GIT_COMMITTER_NAME: "fixer-test",
    GIT_COMMITTER_EMAIL: "fixer-test@example.com",
  };
  writeFileSync(path.join(repoRoot, "target.js"), "const value = 1;\n");
  writeFileSync(path.join(repoRoot, "other.js"), "export const other = 2;\n");
  writeFileSync(path.join(repoRoot, ".gitignore"), "worktrees/\nruns/\n");
  git(["init", "-q"], repoRoot);
  git(["add", "."], repoRoot);
  git(["commit", "-q", "-m", "init"], repoRoot);
  const baseCommit = git(["rev-parse", "HEAD"], repoRoot).trim();
  return { repoRoot, env, baseCommit };
}

function makeManifest(runId, baseCommit, issueOverrides = {}) {
  return {
    schemaVersion: 1,
    runId,
    phase: "selected",
    issue: {
      key: "AYZ-7",
      rule: "javascript:S128",
      severity: "MINOR",
      type: "CODE_SMELL",
      filePath: "target.js",
      line: 1,
      message: "Add a missing break.",
      ...issueOverrides,
    },
    baseCommit,
    sessionId: `sess_${runId}`,
    attempts: 1,
    requiredChecks: ["npm test"],
    createdAt: new Date().toISOString(),
  };
}

function fakeTirionSpawner(scriptActions, options = {}) {
  const { runsRoot, runId } = options;
  const scriptFile = path.join(runsRoot, runId, "fake-script.json");
  const stateFile = path.join(runsRoot, runId, "fake-call-count");
  writeFileSync(scriptFile, JSON.stringify(scriptActions));
  const calls = [];
  const spawn = async (command, args, spawnOptions = {}) => {
    calls.push({ command, args, spawnOptions });
    const result = spawnSync(process.execPath, [FAKE_TIRION, ...args], {
      cwd: spawnOptions.cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        FAKE_TIRION_SCRIPT: scriptFile,
        FAKE_TIRION_STATE: stateFile,
      },
    });
    return {
      exitCode: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      timedOut: false,
    };
  };
  return { spawn, calls };
}

const FAST_SLEEP = async () => {};

function baseOptions(overrides = {}) {
  return {
    tirionCommand: process.execPath,
    sleep: FAST_SLEEP,
    checkRunners: NOOP_CHECK,
    ...overrides,
  };
}

test("loadFixerConfig applies documented defaults and env overrides", () => {
  const defaults = loadFixerConfig({});
  assert.equal(defaults.profile, DEFAULT_TIRION_PROFILE);
  assert.equal(defaults.model, DEFAULT_TIRION_MODEL);
  assert.equal(defaults.timeoutSeconds, DEFAULT_TIRION_TIMEOUT_SECONDS);
  assert.deepEqual(defaults.fallbackModels, [
    "minimaxai/minimax-m3.1-flash",
    "moonshotai/kimi-k3.1-pro",
  ]);

  const configured = loadFixerConfig({
    NS_TIRION_PROFILE: "anthropic",
    NS_TIRION_MODEL: "acme/model-x",
    NS_TIRION_FALLBACK_MODELS: "acme/model-y, acme/model-z",
    NS_TIRION_TIMEOUT: "42",
  });
  assert.equal(configured.profile, "anthropic");
  assert.equal(configured.model, "acme/model-x");
  assert.deepEqual(configured.fallbackModels, ["acme/model-y", "acme/model-z"]);
  assert.equal(configured.timeoutSeconds, 42);

  const invalidTimeout = loadFixerConfig({ NS_TIRION_TIMEOUT: "not-a-number" });
  assert.equal(invalidTimeout.timeoutSeconds, DEFAULT_TIRION_TIMEOUT_SECONDS);
});

test("buildTirionArgs matches the documented command shape", () => {
  const args = buildTirionArgs({
    worktreeDir: "/repo/worktrees/fix/ayz-7",
    sessionId: "sess_run-1",
    prompt: "fix it",
    config: {
      profile: "openai_compatible",
      model: "qwen/qwen4-35b-a3b",
      timeoutSeconds: 600,
    },
    resultFile: "/repo/runs/run-1/tirion-result.json",
  });
  const joined = args.join(" ");
  assert.ok(joined.startsWith("--cd /repo/worktrees/fix/ayz-7 --session-id sess_run-1"));
  assert.ok(joined.includes("--prompt fix it"));
  assert.ok(joined.includes("--prompt-permission-mode fail-on-ask"));
  assert.ok(joined.includes("--timeout 600"));
  assert.ok(joined.includes("--no-subagents"));
  assert.ok(joined.includes("--format result-json"));
  assert.ok(joined.includes("--result-file /repo/runs/run-1/tirion-result.json"));
  assert.ok(joined.includes("--build-provider-profile openai_compatible"));
  assert.ok(joined.includes("--build-base-model qwen/qwen4-35b-a3b"));
});

test("buildPromptText names file, line, rule, message and constraints", () => {
  const text = buildPromptText({
    key: "AYZ-7",
    filePath: "target.js",
    line: 3,
    rule: "javascript:S128",
    message: "Add a break.",
  });
  assert.ok(text.includes("target.js"));
  assert.ok(text.includes("3"));
  assert.ok(text.includes("javascript:S128"));
  assert.ok(text.includes("Add a break."));
  assert.ok(text.toLowerCase().includes("smallest fix"));
  assert.ok(text.toLowerCase().includes("edit only"));
  assert.ok(text.toLowerCase().includes("no dependencies"));
  assert.ok(text.toLowerCase().includes("ask no questions"));
});

test("branchNameForIssueKey lowercases the issue key", () => {
  assert.equal(branchNameForIssueKey("AYZ-7"), "fix/ayz-7");
  assert.equal(branchNameForIssueKey("Issue 42!"), "fix/issue-42");
});

test("classifyTirionResult separates timeouts, provider errors and clean runs", () => {
  assert.equal(classifyTirionResult({ exitCode: 0 }).kind, "ran");
  assert.equal(classifyTirionResult({ exitCode: TIMEOUT_EXIT_CODE }).reason, "timeout");
  assert.equal(classifyTirionResult({ exitCode: TIMEOUT_EXIT_CODE }).kind, "failed_attempt");
  assert.equal(classifyTirionResult({ exitCode: 143 }).kind, "failed_attempt");
  assert.equal(classifyTirionResult({ exitCode: 75 }).kind, "transient");
  assert.equal(classifyTirionResult({ exitCode: 1, stderr: "HTTP 429 too many requests" }).kind, "transient");
  assert.equal(classifyTirionResult({ exitCode: 1, stderr: "provider DEGRADED" }).kind, "transient");
  assert.equal(classifyTirionResult({ exitCode: 1, stderr: "HTTP 503 service unavailable" }).kind, "transient");
  assert.equal(classifyTirionResult({ exitCode: 1, stderr: "HTTP 400 bad request" }).kind, "transient");
  assert.equal(classifyTirionResult({ exitCode: 2, stderr: "usage error" }).kind, "failed_attempt");
});

test("success keeps a local commit on the branch naming the issue key", async (t) => {
  const { repoRoot, baseCommit } = setupRepo(t);
  const runsRoot = path.join(repoRoot, "runs");
  const runId = "run-success";
  createRun(runId, runsRoot);
  const manifest = makeManifest(runId, baseCommit);

  const fake = fakeTirionSpawner(
    [{ kind: "edit", file: "target.js", contents: "const value = 1; // fixed\n" }],
    { repoRoot, runsRoot, runId },
  );

  const result = await fixIssue(
    baseOptions({ manifest, repoRoot, runsRoot, spawnTirion: fake.spawn }),
  );

  assert.equal(result.success, true);
  assert.equal(result.reason, "retained");
  assert.ok(result.commit);

  const branch = branchNameForIssueKey(manifest.issue.key);
  const subject = git(["log", "-1", "--format=%s", branch], repoRoot).trim();
  assert.ok(subject.includes(manifest.issue.key));

  const state = readState(runId, runsRoot);
  assert.equal(state.phase, "retained");

  const events = readEvents(runId, runsRoot);
  assert.ok(events.some((e) => e.type === "fix.started"));
  assert.ok(events.some((e) => e.type === "fix.worktree_created"));
  assert.ok(events.some((e) => e.type === "fix.result_received"));
  assert.ok(events.some((e) => e.type === "fix.retained" && e.commit === result.commit));

  // The branch lives on with the commit, but the worktree directory is removed.
  const branchExists = git(["rev-parse", "--verify", branch], repoRoot).trim();
  assert.ok(branchExists.length > 0);
  const worktreeDir = path.join(repoRoot, "worktrees", branch);
  assert.equal(existsSync(worktreeDir), false);
});

test("an edit to another file is rejected and rolled back", async (t) => {
  const { repoRoot, baseCommit } = setupRepo(t);
  const runsRoot = path.join(repoRoot, "runs");
  const runId = "run-wrong-file";
  createRun(runId, runsRoot);
  const manifest = makeManifest(runId, baseCommit, { key: "ISSUE-WRONG" });

  const fake = fakeTirionSpawner(
    [{ kind: "edit", file: "other.js", contents: "export const other = 3;\n" }],
    { runsRoot, runId },
  );

  const result = await fixIssue(
    baseOptions({ manifest, repoRoot, runsRoot, spawnTirion: fake.spawn }),
  );

  assert.equal(result.success, false);
  assert.match(result.reason, /diff touches other\.js/);

  const events = readEvents(runId, runsRoot);
  const rejected = events.find((e) => e.type === "fix.rejected");
  assert.ok(rejected);
  assert.match(rejected.reason, /other\.js/);

  const state = readState(runId, runsRoot);
  assert.equal(state.phase, "rejected");

  // Rolled back: no commit on the branch, worktree removed.
  const branches = git(["branch", "--list", "--format=%(refname:short)"], repoRoot);
  assert.ok(!branches.includes("fix/ayz-7"), "the fix branch was deleted after rollback");
  const otherUnchanged = readFileSync(path.join(repoRoot, "other.js"), "utf8");
  assert.equal(otherUnchanged, "export const other = 2;\n");
});

test("a failing npm test is rolled back", async (t) => {
  const { repoRoot, baseCommit } = setupRepo(t);
  const runsRoot = path.join(repoRoot, "runs");
  const runId = "run-failing-tests";
  createRun(runId, runsRoot);
  const manifest = makeManifest(runId, baseCommit);

  const fake = fakeTirionSpawner(
    [{ kind: "edit", file: "target.js", contents: "const value = 1; // fixed\n" }],
    { repoRoot, runsRoot, runId },
  );

  const result = await fixIssue(
    baseOptions({
      manifest,
      repoRoot,
      runsRoot,
      spawnTirion: fake.spawn,
      checkRunners: FAILING_CHECK,
    }),
  );

  assert.equal(result.success, false);
  assert.match(result.reason, /npm test/);

  const events = readEvents(runId, runsRoot);
  assert.ok(events.some((e) => e.type === "fix.rejected"));
  assert.equal(readState(runId, runsRoot).phase, "rejected");

  const branches = git(["branch", "--list", "--format=%(refname:short)"], repoRoot);
  assert.ok(!branches.includes("fix/ayz-7"), "the fix branch was deleted after rollback");
});

test("exit 143 counts as a timeout: a failed attempt, not a provider error", async (t) => {
  const { repoRoot, baseCommit } = setupRepo(t);
  const runsRoot = path.join(repoRoot, "runs");
  const runId = "run-timeout";
  createRun(runId, runsRoot);
  // Distinct issue key so this test never shares a branch with another test
  // running against the same temporary repository.
  const manifest = makeManifest(runId, baseCommit, { key: "ISSUE-TIMEOUT" });

  let callIndex = 0;
  const spawner = async (command, args, spawnOptions = {}) => {
    callIndex += 1;
    if (callIndex === 1) {
      // First invocation: Tirion times out (exit 143).
      return { exitCode: TIMEOUT_EXIT_CODE, stdout: "", stderr: "", timedOut: false };
    }
    // Second invocation: Tirion runs and applies the edit.
    writeFileSync(path.join(spawnOptions.cwd, "target.js"), "const value = 1; // fixed\n");
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  };

  const result = await fixIssue(
    baseOptions({ manifest, repoRoot, runsRoot, spawnTirion: spawner }),
  );

  assert.equal(result.success, true);
  const events = readEvents(runId, runsRoot);
  const attempted = events.filter((e) => e.type === "fix.attempted");
  assert.equal(attempted.length, 1, "the timeout counts as one failed attempt");
  assert.equal(attempted[0].attempt, 1);
  const failed = events.filter((e) => e.type === "fix.failed" && e.reason === "timeout");
  assert.equal(failed.length, 1, "the timeout is recorded as a failed attempt");
  assert.ok(!events.some((e) => e.type === "fix.provider_error"), "timeout is not a provider error");
  assert.ok(
    events.some((e) => e.type === "fix.result_received"),
    "the later successful run is recorded separately",
  );
});

test("a provider error retries without counting an attempt", async (t) => {
  const { repoRoot, baseCommit } = setupRepo(t);
  const runsRoot = path.join(repoRoot, "runs");
  const runId = "run-provider-error";
  createRun(runId, runsRoot);
  const manifest = makeManifest(runId, baseCommit);

  const scriptFile = path.join(runsRoot, runId, "fake-script.json");
  const stateFile = path.join(runsRoot, runId, "fake-call-count");
  writeFileSync(
    scriptFile,
    JSON.stringify([
      { kind: "provider-error", exitCode: 75, message: "HTTP 429 rate limit exceeded" },
      { kind: "edit", file: "target.js", contents: "const value = 1; // fixed\n" },
    ]),
  );
  const spawn = async (command, args, spawnOptions = {}) => {
    const result = spawnSync(process.execPath, [FAKE_TIRION, ...args], {
      cwd: spawnOptions.cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        FAKE_TIRION_SCRIPT: scriptFile,
        FAKE_TIRION_STATE: stateFile,
      },
    });
    return {
      exitCode: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      timedOut: false,
    };
  };

  const result = await fixIssue(
    baseOptions({ manifest, repoRoot, runsRoot, spawnTirion: spawn }),
  );

  assert.equal(result.success, true);
  const events = readEvents(runId, runsRoot);
  const providerErrors = events.filter((e) => e.type === "fix.provider_error");
  assert.equal(providerErrors.length, 1);
  const attempted = events.filter((e) => e.type === "fix.attempted");
  assert.equal(attempted.length, 0, "the provider error did not consume an attempt");
});

test("three provider failures switch to the next fallback model", async (t) => {
  const { repoRoot, baseCommit } = setupRepo(t);
  const runsRoot = path.join(repoRoot, "runs");
  const runId = "run-fallback";
  createRun(runId, runsRoot);
  const manifest = makeManifest(runId, baseCommit);

  const scriptFile = path.join(runsRoot, runId, "fake-script.json");
  const stateFile = path.join(runsRoot, runId, "fake-call-count");
  writeFileSync(
    scriptFile,
    JSON.stringify([
      { kind: "provider-error", exitCode: 75, message: "HTTP 503 service unavailable" },
      { kind: "provider-error", exitCode: 75, message: "HTTP 503 service unavailable" },
      { kind: "provider-error", exitCode: 75, message: "HTTP 503 service unavailable" },
      { kind: "edit", file: "target.js", contents: "const value = 1; // fixed\n" },
    ]),
  );
  const seenModels = [];
  const spawn = async (command, args, spawnOptions = {}) => {
    const modelIndex = args.indexOf("--build-base-model") + 1;
    seenModels.push(args[modelIndex]);
    const result = spawnSync(process.execPath, [FAKE_TIRION, ...args], {
      cwd: spawnOptions.cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        FAKE_TIRION_SCRIPT: scriptFile,
        FAKE_TIRION_STATE: stateFile,
      },
    });
    return {
      exitCode: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      timedOut: false,
    };
  };

  const result = await fixIssue(
    baseOptions({ manifest, repoRoot, runsRoot, spawnTirion: spawn }),
  );

  assert.equal(result.success, true);
  assert.deepEqual(seenModels, [
    DEFAULT_TIRION_MODEL,
    DEFAULT_TIRION_MODEL,
    DEFAULT_TIRION_MODEL,
    DEFAULT_FALLBACK_MODELS[0],
  ]);
  const events = readEvents(runId, runsRoot);
  const switchEvent = events.find((e) => e.type === "fix.model_switch");
  assert.ok(switchEvent);
  assert.equal(switchEvent.fromModel, DEFAULT_TIRION_MODEL);
  assert.equal(switchEvent.toModel, DEFAULT_FALLBACK_MODELS[0]);
  assert.equal(
    events.filter((e) => e.type === "fix.attempted").length,
    0,
    "provider errors never consume attempts",
  );
});

test("a restart does not repeat a fix that already has a commit", async (t) => {
  const { repoRoot, baseCommit } = setupRepo(t);
  const runsRoot = path.join(repoRoot, "runs");
  const runId = "run-restart";
  createRun(runId, runsRoot);
  const manifest = makeManifest(runId, baseCommit);

  const fake = fakeTirionSpawner(
    [{ kind: "edit", file: "target.js", contents: "const value = 1; // fixed\n" }],
    { runsRoot, runId },
  );

  const first = await fixIssue(
    baseOptions({ manifest, repoRoot, runsRoot, spawnTirion: fake.spawn }),
  );
  assert.equal(first.success, true);
  const callsAfterFirst = fake.calls.length;

  // Simulate a restart: a brand-new process calls fixIssue for the same run.
  const second = await fixIssue(
    baseOptions({ manifest, repoRoot, runsRoot, spawnTirion: fake.spawn }),
  );
  assert.equal(second.success, true);
  assert.equal(second.reason, "already retained");
  assert.equal(second.commit, first.commit);
  assert.equal(fake.calls.length, callsAfterFirst, "Tirion is not run again");

  const events = readEvents(runId, runsRoot);
  const skipped = events.filter((e) => e.type === "fix.skipped");
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].reason, "already_retained");
  assert.equal(events.filter((e) => e.type === "fix.retained").length, 1);
});
