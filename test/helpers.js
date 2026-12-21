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

// Records every call so tests can assert the PR was opened exactly once,
// that comments/close happened on rejection, and that no secret leaked.
export function createFakeGithub(options = {}) {
  const calls = {
    findOpenPrByHead: [],
    openPullRequest: [],
    commentOnIssue: [],
    closePullRequest: [],
  };
  const state = {
    openPrs: [...(options.openPrs ?? [])],
    nextNumber: options.nextNumber ?? 101,
  };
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
  };
}

// A scripted Sonar client: each entry is one polling round. A gate status of
// null or "NONE" means the PR analysis is not ready yet. "analysisDate": null
// forces the pull-request-list readiness check to answer "missing analysis
// date"; when the field is absent the PR counts as listed with an analysis
// date, matching the old gate-only behavior.
export function createFakeSonar(script) {
  const calls = { gate: 0, issues: 0, analysis: 0 };
  const entryFor = (count) => script[Math.min(count - 1, script.length - 1)];
  return {
    calls,
    async projectGateStatus(projectKey, prNumber) {
      calls.gate += 1;
      return entryFor(calls.gate).gate;
    },
    // Readiness follows the same round as the gate poll that precedes it.
    async analysisCompleted(projectKey, prNumber) {
      calls.analysis += 1;
      const entry = entryFor(calls.gate);
      return entry.analysisDate === undefined ? true : entry.analysisDate !== null;
    },
    async openIssues(projectKey, prNumber) {
      calls.issues += 1;
      return entryFor(calls.issues).issues ?? [];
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
