import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBinOnce } from "../src/bins.js";

// Shared test helpers: fakes and setup helpers reused by run-one, fixer and
// publisher tests. Keeping them here avoids duplicated copies of the same
// fake clients across test files.

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FAKE_TIRION = path.join(HERE, "..", "fixtures", "fake-tirion.mjs");
export const FAKE_TOKEN = "ghp_test_token_never_leaks_123";

export const NOOP_CHECK = Object.freeze({
  "npm test": async () => ({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false }),
});
export const FAILING_CHECK = Object.freeze({
  "npm test": async () => ({ exitCode: 1, stdout: "failing test", stderr: "", timedOut: false }),
});
export const FAST_SLEEP = async () => {};
export const FIXED_TARGET = "const value = 1; // fixed\n";

export function git(args, cwd) {
  // Launch git through the absolute path resolved by src/bins.js so the
  // program is never started by bare name via PATH.
  return execFileSync(resolveBinOnce("git"), args, { cwd, encoding: "utf8" });
}

export function normalizeSpawnResult(result) {
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    timedOut: false,
  };
}

// Fake Tirion spawner. Writes the script file under the run directory before
// the first spawn, and records every call so tests can assert how often
// Tirion ran.
export function fakeTirionSpawner(scriptActions, options = {}) {
  const { runsRoot, runId, onSpawn } = options;
  const scriptFile = path.join(runsRoot, runId, "fake-script.json");
  const stateFile = path.join(runsRoot, runId, "fake-call-count");
  // The run directory may not exist yet (runOne creates it later); the script
  // file must land there before the first Tirion call.
  mkdirSync(path.dirname(scriptFile), { recursive: true });
  writeFileSync(scriptFile, JSON.stringify(scriptActions));
  const calls = [];
  const spawn = async (command, args, spawnOptions = {}) => {
    calls.push({ command, args, spawnOptions });
    if (onSpawn) onSpawn(args);
    const result = spawnSync(process.execPath, [FAKE_TIRION, ...args], {
      cwd: spawnOptions.cwd ?? process.cwd(),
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

// One SonarCloud check run as the GitHub checks API reports it: the name or
// the app slug contains "SonarCloud", status/conclusion carry the gate.
export function sonarCheckRun({
  status = "completed",
  conclusion = "success",
  name = "SonarCloud Quality Gate",
  slug = "sonarcloud",
} = {}) {
  return { name, app: { slug }, status, conclusion };
}

// Records every call so tests can assert the PR was opened exactly once,
// that comments/close happened on rejection, and that no secret leaked.
// options.checkRounds scripts the commit's check runs: one entry per
// listCheckRuns polling round, the last entry repeating. The default is a
// successful SonarCloud check run, so the default verification path
// accepts on the first round.
export function createFakeGithub(options = {}) {
  const calls = {
    findOpenPrByHead: [],
    openPullRequest: [],
    commentOnIssue: [],
    closePullRequest: [],
    listCheckRuns: [],
  };
  const state = {
    openPrs: [...(options.openPrs ?? [])],
    nextNumber: options.nextNumber ?? 101,
  };
  const checkRounds = options.checkRounds ?? [[sonarCheckRun()]];
  return {
    calls,
    state,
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
    async commentOnIssue(prNumber, message) {
      calls.commentOnIssue.push({ prNumber, message });
      return { id: 1 };
    },
    async closePullRequest(prNumber) {
      calls.closePullRequest.push(prNumber);
      const pr = state.openPrs.find((candidate) => candidate.number === prNumber);
      if (pr) pr.state = "closed";
      return pr;
    },
    async listCheckRuns(sha) {
      calls.listCheckRuns.push(sha);
      const round = checkRounds[Math.min(calls.listCheckRuns.length - 1, checkRounds.length - 1)];
      return round;
    },
  };
}

// A scripted Sonar client: each entry is one polling round of the PR's open
// issues (an array of { key, ... }). The last entry repeats. openIssues is
// the only Sonar endpoint the publisher still uses; the gate verdict comes
// from GitHub check runs (see createFakeGithub).
export function createFakeSonar(rounds) {
  const calls = { issues: 0 };
  const entryFor = (count) => rounds[Math.min(count - 1, rounds.length - 1)] ?? [];
  return {
    calls,
    async openIssues(projectKey, prNumber) {
      calls.issues += 1;
      return entryFor(calls.issues);
    },
  };
}

// Faked base-commit resolver: every call returns the scripted commit, or
// throws when the script asks for a failure. The night-run loop resolves the
// base commit through this seam, so no test starts real git for it.
export function fakeCommitResolver(commits) {
  const calls = { count: 0 };
  return {
    calls,
    async resolve() {
      calls.count += 1;
      const next = commits[Math.min(calls.count - 1, commits.length - 1)];
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

// Faked git operations so tests never push to a remote.
export function fakeGitOps(results = {}) {
  const calls = { remoteBranchExists: 0, pushFixBranch: 0, deleteRemoteBranch: 0 };
  return {
    calls,
    async remoteBranchExists() {
      calls.remoteBranchExists += 1;
      return results.remoteBranchExists ?? false;
    },
    async pushFixBranch() {
      calls.pushFixBranch += 1;
      return { exitCode: results.pushExitCode ?? 0, stdout: "", stderr: "", timedOut: false };
    },
    async deleteRemoteBranch() {
      calls.deleteRemoteBranch += 1;
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  };
}

export function providerErrorScript(count, message) {
  return Array.from({ length: count }, () => ({
    kind: "provider-error",
    exitCode: 75,
    message,
  }));
}

// Fails with the given exit code and stderr on the first call, then applies
// the edit: the first call exercises the failure path, the second completes
// the fix.
export function failThenEditSpawner(exitCode, stderrMessage) {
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

export function assertBranchDeleted(repoRoot, branch) {
  const branches = git(["branch", "--list", "--format=%(refname:short)"], repoRoot);
  assert.ok(!branches.includes(branch), `the ${branch} branch was deleted after rollback`);
}

// Captures console.log lines for the duration of body and returns them along
// with body's result. The original console.log is always restored, even when
// body throws.
export async function captureConsoleLog(body) {
  const logs = [];
  const originalLog = console.log;
  console.log = (line) => logs.push(line);
  try {
    const result = await body();
    return { logs, result };
  } finally {
    console.log = originalLog;
  }
}

// Runs body with GITHUB_TOKEN set to the fake token, restoring the previous
// value afterwards so no test depends on the host environment.
export async function withFakeToken(body) {
  const saved = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = FAKE_TOKEN;
  try {
    return await body();
  } finally {
    if (saved === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = saved;
  }
}
