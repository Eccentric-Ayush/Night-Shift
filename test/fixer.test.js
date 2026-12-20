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
  USAGE_EXIT_CODE,
  NOT_FOUND_EXIT_CODE,
  PROVIDER_EXIT_CODE,
  INTERRUPTED_EXIT_CODE,
  TIMEOUT_EXIT_CODE,
  branchNameForIssueKey,
  buildPromptText,
  buildTirionArgs,
  classifyTirionResult,
  fixIssue,
  loadFixerConfig,
} from "../src/fixer.js";

import { createRun, readEvents, readState, sessionIdForRun } from "../src/ledger.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_TIRION = path.join(HERE, "..", "fixtures", "fake-tirion.mjs");

const NOOP_CHECK = Object.freeze({
  "npm test": async () => ({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false }),
});
const FAILING_CHECK = Object.freeze({
  "npm test": async () => ({ exitCode: 1, stdout: "failing test", stderr: "", timedOut: false }),
});
const FAST_SLEEP = async () => {};
const FIXED_TARGET = "const value = 1; // fixed\n";

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

// --- Shared setup helpers -------------------------------------------------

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
    sessionId: sessionIdForRun(runId),
    attempts: 1,
    requiredChecks: ["npm test"],
    createdAt: new Date().toISOString(),
  };
}

// One stop for the setup every integration test repeats: temporary repo,
// run directory, ledger run and handoff manifest.
function setupFixRun(t, runId, issueOverrides = {}) {
  const { repoRoot, baseCommit } = setupRepo(t);
  const runsRoot = path.join(repoRoot, "runs");
  createRun(runId, runsRoot);
  const manifest = makeManifest(runId, baseCommit, issueOverrides);
  return { repoRoot, runsRoot, runId, manifest, baseCommit };
}

function fakeEditScript(file = "target.js", contents = FIXED_TARGET) {
  return [{ kind: "edit", file, contents }];
}

function providerErrorScript(count, message) {
  return Array.from({ length: count }, () => ({
    kind: "provider-error",
    exitCode: 75,
    message,
  }));
}

function normalizeSpawnResult(result) {
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    timedOut: false,
  };
}

function fakeTirionSpawner(scriptActions, options = {}) {
  const { runsRoot, runId, onSpawn } = options;
  const scriptFile = path.join(runsRoot, runId, "fake-script.json");
  const stateFile = path.join(runsRoot, runId, "fake-call-count");
  writeFileSync(scriptFile, JSON.stringify(scriptActions));
  const calls = [];
  const spawn = async (command, args, spawnOptions = {}) => {
    calls.push({ command, args, spawnOptions });
    if (onSpawn) onSpawn(args);
    const result = spawnSync(process.execPath, [FAKE_TIRION, ...args], {
      cwd: spawnOptions.cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        FAKE_TIRION_SCRIPT: scriptFile,
        FAKE_TIRION_STATE: stateFile,
      },
    });
    return normalizeSpawnResult(result);
  };
  return { spawn, calls };
}

// Spawner for the timeout test: first call times out (exit 143), the second
// applies the edit.
function timeoutThenEditSpawner() {
  let callIndex = 0;
  return async (command, args, spawnOptions = {}) => {
    callIndex += 1;
    if (callIndex === 1) {
      return { exitCode: TIMEOUT_EXIT_CODE, stdout: "", stderr: "", timedOut: false };
    }
    writeFileSync(path.join(spawnOptions.cwd, "target.js"), FIXED_TARGET);
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  };
}

function baseOptions(overrides = {}) {
  return {
    tirionCommand: process.execPath,
    sleep: FAST_SLEEP,
    checkRunners: NOOP_CHECK,
    ...overrides,
  };
}

async function runFix({ setup, spawnTirion, checkRunners = NOOP_CHECK }) {
  return fixIssue(
    baseOptions({
      manifest: setup.manifest,
      repoRoot: setup.repoRoot,
      runsRoot: setup.runsRoot,
      spawnTirion,
      checkRunners,
    }),
  );
}

function assertBranchDeleted(repoRoot, branch) {
  const branches = git(["branch", "--list", "--format=%(refname:short)"], repoRoot);
  assert.ok(!branches.includes(branch), `the ${branch} branch was deleted after rollback`);
}

// --- Unit tests ------------------------------------------------------------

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
    sessionId: sessionIdForRun("run-1"),
    prompt: "fix it",
    config: {
      profile: "openai_compatible",
      model: "qwen/qwen4-35b-a3b",
      timeoutSeconds: 600,
    },
    resultFile: "/repo/runs/run-1/tirion-result.json",
  });
  const joined = args.join(" ");
  assert.ok(joined.startsWith("--cd /repo/worktrees/fix/ayz-7 --session-id ns-run-1"));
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
  assert.equal(classifyTirionResult({ exitCode: PROVIDER_EXIT_CODE }).kind, "transient");
  assert.equal(classifyTirionResult({ exitCode: 1, stderr: "HTTP 429 too many requests" }).kind, "transient");
  assert.equal(classifyTirionResult({ exitCode: 1, stderr: "provider DEGRADED" }).kind, "transient");
  assert.equal(classifyTirionResult({ exitCode: 1, stderr: "HTTP 503 service unavailable" }).kind, "transient");
  assert.equal(classifyTirionResult({ exitCode: 1, stderr: "HTTP 400 bad request" }).kind, "transient");
});

test("classifyTirionResult maps exit 2 to a usage error", () => {
  const result = classifyTirionResult({ exitCode: USAGE_EXIT_CODE, stderr: "unknown flag --nope" });
  assert.equal(result.kind, "usage_error");
  assert.ok(result.reason.includes("usage error"));
});

test("classifyTirionResult maps exit 3 to not found", () => {
  const result = classifyTirionResult({ exitCode: NOT_FOUND_EXIT_CODE, stderr: "command not found" });
  assert.equal(result.kind, "not_found");
  assert.ok(result.reason.includes("not found"));
});

test("classifyTirionResult maps exit 130 to an interruption", () => {
  const result = classifyTirionResult({ exitCode: INTERRUPTED_EXIT_CODE });
  assert.equal(result.kind, "interrupted");
  assert.ok(result.reason.includes("interrupted"));
});

test("classifyTirionResult treats other non-zero codes as failed attempts", () => {
  assert.equal(classifyTirionResult({ exitCode: 1 }).kind, "failed_attempt");
  assert.equal(classifyTirionResult({ exitCode: 42, stderr: "something odd" }).kind, "failed_attempt");
  assert.ok(
    classifyTirionResult({ exitCode: 42, stderr: "something odd" }).reason.includes("something odd"),
  );
});

test("sessionIdForRun never uses Tirion's reserved sess_ prefix", () => {
  assert.equal(sessionIdForRun("run-123"), "ns-run-123");
});

// --- Integration tests -----------------------------------------------------

test("success keeps a local commit on the branch naming the issue key", async (t) => {
  const setup = setupFixRun(t, "run-success");
  const fake = fakeTirionSpawner(fakeEditScript(), setup);

  const result = await runFix({ setup, spawnTirion: fake.spawn });

  assert.equal(result.success, true);
  assert.equal(result.reason, "retained");
  assert.ok(result.commit);

  const branch = branchNameForIssueKey(setup.manifest.issue.key);
  const subject = git(["log", "-1", "--format=%s", branch], setup.repoRoot).trim();
  assert.ok(subject.includes(setup.manifest.issue.key));

  const state = readState(setup.runId, setup.runsRoot);
  assert.equal(state.phase, "retained");

  const events = readEvents(setup.runId, setup.runsRoot);
  assert.ok(events.some((e) => e.type === "fix.started"));
  assert.ok(events.some((e) => e.type === "fix.worktree_created"));
  assert.ok(events.some((e) => e.type === "fix.result_received"));
  assert.ok(events.some((e) => e.type === "fix.retained" && e.commit === result.commit));

  // The branch lives on with the commit, but the worktree directory is removed.
  const branchExists = git(["rev-parse", "--verify", branch], setup.repoRoot).trim();
  assert.ok(branchExists.length > 0);
  const worktreeDir = path.join(setup.repoRoot, "worktrees", branch);
  assert.equal(existsSync(worktreeDir), false);
});

test("an edit to another file is rejected and rolled back", async (t) => {
  // Distinct issue key so this test never shares a branch with another test
  // running against the same temporary repository.
  const setup = setupFixRun(t, "run-wrong-file", { key: "ISSUE-WRONG" });
  const fake = fakeTirionSpawner(
    fakeEditScript("other.js", "export const other = 3;\n"),
    setup,
  );

  const result = await runFix({ setup, spawnTirion: fake.spawn });

  assert.equal(result.success, false);
  assert.match(result.reason, /diff touches other\.js/);

  const events = readEvents(setup.runId, setup.runsRoot);
  const rejected = events.find((e) => e.type === "fix.rejected");
  assert.ok(rejected);
  assert.match(rejected.reason, /other\.js/);

  const state = readState(setup.runId, setup.runsRoot);
  assert.equal(state.phase, "rejected");

  assertBranchDeleted(setup.repoRoot, "fix/issue-wrong");
  const otherUnchanged = readFileSync(path.join(setup.repoRoot, "other.js"), "utf8");
  assert.equal(otherUnchanged, "export const other = 2;\n");
});

test("a failing npm test is rolled back", async (t) => {
  const setup = setupFixRun(t, "run-failing-tests");
  const fake = fakeTirionSpawner(fakeEditScript(), setup);

  const result = await runFix({ setup, spawnTirion: fake.spawn, checkRunners: FAILING_CHECK });

  assert.equal(result.success, false);
  assert.match(result.reason, /npm test/);

  const events = readEvents(setup.runId, setup.runsRoot);
  assert.ok(events.some((e) => e.type === "fix.rejected"));
  assert.equal(readState(setup.runId, setup.runsRoot).phase, "rejected");

  assertBranchDeleted(setup.repoRoot, "fix/ayz-7");
});

test("exit 143 counts as a timeout: a failed attempt, not a provider error", async (t) => {
  const setup = setupFixRun(t, "run-timeout", { key: "ISSUE-TIMEOUT" });

  const result = await runFix({ setup, spawnTirion: timeoutThenEditSpawner() });

  assert.equal(result.success, true);
  const events = readEvents(setup.runId, setup.runsRoot);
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

// Fails once with a specific exit code and stderr, then applies the edit: the
// first call exercises the classification, the second completes the fix.
function failThenEditSpawner(exitCode, stderrMessage) {
  let callIndex = 0;
  return async (command, args, spawnOptions = {}) => {
    callIndex += 1;
    if (callIndex === 1) {
      return { exitCode, stdout: "", stderr: stderrMessage, timedOut: false };
    }
    writeFileSync(path.join(spawnOptions.cwd, "target.js"), FIXED_TARGET);
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  };
}

test("exit 2 fails immediately without retrying or switching models", async (t) => {
  const setup = setupFixRun(t, "run-usage-error", { key: "ISSUE-USAGE" });
  const spawn = failThenEditSpawner(USAGE_EXIT_CODE, "error: unknown option --bogus");

  const result = await runFix({ setup, spawnTirion: spawn });

  assert.equal(result.success, false);
  assert.ok(result.reason.includes("usage error"));

  const events = readEvents(setup.runId, setup.runsRoot);
  assert.equal(events.filter((e) => e.type === "fix.attempted").length, 0, "no attempt counted");
  assert.ok(
    !events.some((e) => e.type === "fix.provider_error"),
    "not recorded as a provider error",
  );
  assert.ok(
    !events.some((e) => e.type === "fix.model_switch"),
    "no fallback model is tried",
  );
  const failed = events.find((e) => e.type === "fix.failed");
  assert.ok(failed, "the failure is visible in the ledger");
  assert.ok(failed.stderrTail.includes("unknown option"), "the stderr tail is saved");
  assert.equal(readState(setup.runId, setup.runsRoot).phase, "rejected");
});

test("exit 3 fails immediately as not found", async (t) => {
  const setup = setupFixRun(t, "run-not-found", { key: "ISSUE-NOTFOUND" });
  const spawn = failThenEditSpawner(NOT_FOUND_EXIT_CODE, "tirion: command not found");

  const result = await runFix({ setup, spawnTirion: spawn });

  assert.equal(result.success, false);
  assert.ok(result.reason.includes("not found"));
  const events = readEvents(setup.runId, setup.runsRoot);
  assert.equal(events.filter((e) => e.type === "fix.attempted").length, 0);
  const failed = events.find((e) => e.type === "fix.failed");
  assert.ok(failed.stderrTail.includes("command not found"));
});

test("exit 130 fails immediately as an interruption", async (t) => {
  const setup = setupFixRun(t, "run-interrupted", { key: "ISSUE-INTERRUPTED" });
  const spawn = failThenEditSpawner(INTERRUPTED_EXIT_CODE, "interrupted by signal");

  const result = await runFix({ setup, spawnTirion: spawn });

  assert.equal(result.success, false);
  assert.ok(result.reason.includes("interrupted"));
  const events = readEvents(setup.runId, setup.runsRoot);
  assert.equal(events.filter((e) => e.type === "fix.attempted").length, 0);
  assert.ok(!events.some((e) => e.type === "fix.provider_error"));
  const failed = events.find((e) => e.type === "fix.failed");
  assert.ok(failed.stderrTail.includes("interrupted by signal"));
});

test("a plain failed attempt records the stderr tail in fix.failed", async (t) => {
  const setup = setupFixRun(t, "run-generic-failure", { key: "ISSUE-GENERIC" });
  // Fails once with exit 1, then succeeds: the retry-after-failure path must
  // carry the stderr tail in the ledger.
  const spawn = failThenEditSpawner(1, "boom: unexpected failure detail");

  const result = await runFix({ setup, spawnTirion: spawn });

  assert.equal(result.success, true);
  const events = readEvents(setup.runId, setup.runsRoot);
  const failed = events.find((e) => e.type === "fix.failed");
  assert.ok(failed, "the failed attempt is recorded");
  assert.ok(
    failed.stderrTail && failed.stderrTail.includes("unexpected failure detail"),
    "fix.failed carries the stderr tail",
  );
});

test("a provider error retries without counting an attempt", async (t) => {
  const setup = setupFixRun(t, "run-provider-error");
  const fake = fakeTirionSpawner(
    [
      { kind: "provider-error", exitCode: 75, message: "HTTP 429 rate limit exceeded" },
      ...fakeEditScript(),
    ],
    setup,
  );

  const result = await runFix({ setup, spawnTirion: fake.spawn });

  assert.equal(result.success, true);
  const events = readEvents(setup.runId, setup.runsRoot);
  const providerErrors = events.filter((e) => e.type === "fix.provider_error");
  assert.equal(providerErrors.length, 1);
  const attempted = events.filter((e) => e.type === "fix.attempted");
  assert.equal(attempted.length, 0, "the provider error did not consume an attempt");
});

test("three provider failures switch to the next fallback model", async (t) => {
  const setup = setupFixRun(t, "run-fallback");
  const seenModels = [];
  const fake = fakeTirionSpawner(
    [...providerErrorScript(3, "HTTP 503 service unavailable"), ...fakeEditScript()],
    { ...setup, onSpawn: (args) => seenModels.push(args[args.indexOf("--build-base-model") + 1]) },
  );

  const result = await runFix({ setup, spawnTirion: fake.spawn });

  assert.equal(result.success, true);
  assert.deepEqual(seenModels, [
    DEFAULT_TIRION_MODEL,
    DEFAULT_TIRION_MODEL,
    DEFAULT_TIRION_MODEL,
    DEFAULT_FALLBACK_MODELS[0],
  ]);
  const events = readEvents(setup.runId, setup.runsRoot);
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
  const setup = setupFixRun(t, "run-restart");
  const fake = fakeTirionSpawner(fakeEditScript(), setup);

  const first = await runFix({ setup, spawnTirion: fake.spawn });
  assert.equal(first.success, true);
  const callsAfterFirst = fake.calls.length;

  // Simulate a restart: a brand-new process calls fixIssue for the same run.
  const second = await runFix({ setup, spawnTirion: fake.spawn });
  assert.equal(second.success, true);
  assert.equal(second.reason, "already retained");
  assert.equal(second.commit, first.commit);
  assert.equal(fake.calls.length, callsAfterFirst, "Tirion is not run again");

  const events = readEvents(setup.runId, setup.runsRoot);
  const skipped = events.filter((e) => e.type === "fix.skipped");
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].reason, "already_retained");
  assert.equal(events.filter((e) => e.type === "fix.retained").length, 1);
});
