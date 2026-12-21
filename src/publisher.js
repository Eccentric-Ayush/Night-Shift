// Step 4b: the Publisher. After the Fixer retains a commit on a fix
// branch (fix/<issue-key>), the publisher pushes the branch to origin,
// opens a pull request into main through the GitHub REST API, waits for the
// SonarCloud gate through the commit's GitHub check runs, and either records
// "verified", closes the PR and records "rejected", or leaves the PR open
// and records "unverified".
//
// Safety rules enforced here:
// - The token comes from the GITHUB_TOKEN environment variable only; it is
//   never logged, never in a command line or URL, never written to disk.
// - The push authenticates through GIT_ASKPASS pointing at a script that
//   prints the token from the environment, so the token never appears in
//   any argument.
// - Never force-push, never merge, never touch main.
// - A restart never opens a second PR: existing remote branches and PRs are
//   checked first, and the dispositions file persists between runs.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { appendEvent } from "./ledger.js";
import { resolveBinOnce } from "./bins.js";
import { GitHubClient } from "./github-client.js";
import { SonarVerifyClient, evaluateAcceptance, findSonarCheckRun } from "./sonar-verify.js";
import { getDisposition, setDisposition } from "./dispositions.js";

export const PR_BASE_BRANCH = "main";
export const PR_POLL_INTERVAL_MS = 20 * 1000;
export const PR_POLL_TIMEOUT_MS = 10 * 60 * 1000;
// Hard bound on polling rounds: 10 minutes at 20-second intervals. The
// deadline check below is the primary guard; this cap keeps the loop finite
// even if a caller supplies a clock that never advances.
export const MAX_POLL_ROUNDS = 600;
// The askpass script only echoes the token from the environment; the token
// is never an argument and never a file on disk.
const ASKPASS_SOURCE = "#!/bin/sh\nprintf '%s' \"$GITHUB_TOKEN\"\n";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function branchNameForIssueKey(issueKey) {
  const lowered = String(issueKey).toLowerCase();
  let slug = "";
  let pendingDash = false;
  for (const char of lowered) {
    if ((char >= "a" && char <= "z") || (char >= "0" && char <= "9")) {
      if (pendingDash && slug !== "") slug += "-";
      pendingDash = false;
      slug += char;
    } else {
      pendingDash = true;
    }
  }
  return `fix/${slug}`;
}

export function buildPrTitle({ rule, filePath }) {
  return `Night Shift: fix ${rule} in ${filePath}`;
}

export function buildPrBody({ issueKey, rule, filePath, line, passedChecks }) {
  const lines = [
    `Night Shift opened this pull request automatically.`,
    "",
    `- Issue key: ${issueKey}`,
    `- Rule: ${rule}`,
    `- File: ${filePath}`,
    `- Line: ${line ?? "?"}`,
    "",
    "Checks passed:",
  ];
  for (const check of passedChecks) {
    lines.push(`- ${check}`);
  }
  return lines.join("\n");
}

// Launches git through its absolute path (src/bins.js) with GIT_ASKPASS set
// to the token-printing script, so the token is never an argument.
async function gitWithAskpass(gitBin, askpassPath, args, options = {}) {
  // GIT_TERMINAL_PROMPT=0 makes git fail instead of prompting interactively
  // if the askpass helper cannot supply credentials.
  const env = { ...process.env, GIT_ASKPASS: askpassPath, GIT_TERMINAL_PROMPT: "0" };
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(gitBin, args, { cwd: options.cwd, env });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, options.timeoutMs ?? 120000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr, timedOut: false });
    });
  });
}

// Writes the askpass helper script next to the dispositions file (runs/ is
// ignored by git and never tracked). The script only prints the token from
// the environment; the token itself is never written to disk. Exported for
// tests that assert the script never contains a token value.
export function writeAskpassScript(runsRoot) {
  const dir = path.resolve(runsRoot);
  mkdirSync(dir, { recursive: true });
  const scriptPath = path.join(dir, "git-askpass.sh");
  writeFileSync(scriptPath, ASKPASS_SOURCE, { mode: 0o700 });
  chmodSync(scriptPath, 0o700);
  return scriptPath;
}

// The git seams the publisher uses. The default implementation launches
// git through its absolute path (src/bins.js) with GIT_ASKPASS set to the
// token-printing script, so the token is never an argument, a URL, or disk.
export function createGitOps(gitBin, askpassPathFor) {
  return {
    async remoteBranchExists(branch) {
      const askpassPath = askpassPathFor();
      const result = await gitWithAskpass(gitBin, askpassPath, [
        "ls-remote",
        "--exit-code",
        "--heads",
        "origin",
        `refs/heads/${branch}`,
      ]);
      return result.exitCode === 0;
    },
    async pushFixBranch(repoRoot, branch) {
      const askpassPath = askpassPathFor();
      return gitWithAskpass(gitBin, askpassPath, [
        "-C",
        repoRoot,
        "push",
        "origin",
        `${branch}:${branch}`,
      ]);
    },
    async deleteRemoteBranch(repoRoot, branch) {
      const askpassPath = askpassPathFor();
      return gitWithAskpass(gitBin, askpassPath, [
        "-C",
        repoRoot,
        "push",
        "origin",
        `:refs/heads/${branch}`,
      ]);
    },
  };
}

// Polls the commit's GitHub check runs until the SonarCloud gate is ready and
// decides. project_status answers NONE for pull requests even after a passing
// analysis, so the gate verdict comes from the check runs: the check run whose
// app or name contains "SonarCloud" (case-insensitive). Gate OK means status
// "completed" with conclusion "success"; gate failed means "completed" with
// conclusion "failure"; anything else (queued, in progress, missing) is "not
// ready yet" and the poll keeps going. Every poll result is recorded as a
// ledger event (status and conclusion, never the token) so a stuck
// verification is visible in events.jsonl. The deadline always ends in
// "unverified" with the PR left open. A target issue that is no longer
// reported at all counts as fixed.
export async function waitForVerification({
  github,
  sonar,
  headSha,
  projectKey,
  prNumber,
  targetIssueKey,
  baselineIssueKeys,
  pollIntervalMs = PR_POLL_INTERVAL_MS,
  timeoutMs = PR_POLL_TIMEOUT_MS,
  sleep: sleepFn = sleep,
  now = Date.now,
  log = null,
}) {
  const deadline = now() + timeoutMs;
  let last = null;
  for (let round = 0; round < MAX_POLL_ROUNDS; round++) {
    const checkRuns = await github.listCheckRuns(headSha);
    const { checkRun, verdict: gateVerdict } = findSonarCheckRun(checkRuns);
    const poll = { status: checkRun?.status ?? null, conclusion: checkRun?.conclusion ?? null };
    if (typeof log === "function") {
      log("publish.verify_poll", { prNumber, headSha, round, ...poll });
    }
    if (gateVerdict === "ok") {
      // A successful check with a still-open target issue or new open issues
      // is not ready yet: keep polling until the analysis settles or the
      // deadline passes.
      const issues = await sonar.openIssues(projectKey, prNumber);
      const verdict = evaluateAcceptance({
        checkOk: true,
        issues,
        targetIssueKey,
        baselineIssueKeys,
      });
      last = { gate: gateVerdict, issues, verdict };
      if (verdict.accept) {
        return { outcome: "verified", gate: gateVerdict, issues, verdict };
      }
    } else if (gateVerdict === "failed") {
      // A failed gate is final: the fix did not clear it, so stop polling.
      return { outcome: "rejected", gate: gateVerdict, issues: [], verdict: null };
    }
    if (round > 0 && now() >= deadline) {
      return { outcome: "unverified", gate: last?.gate ?? null, issues: last?.issues ?? [], verdict: null };
    }
    await sleepFn(pollIntervalMs);
  }
  return { outcome: "unverified", gate: last?.gate ?? null, issues: last?.issues ?? [], verdict: null };
}

// The publisher entry point. Called after the Fixer retains a commit.
// Options carry injected github/sonar clients, sleeps and clocks so tests
// never touch the network; defaults resolve the real clients and binaries.
export async function publishFix(options = {}) {
  const {
    issue,
    commit,
    repoRoot = process.cwd(),
    runsRoot = "runs",
    runId,
    projectKey,
    passedChecks = ["npm test"],
    github = new GitHubClient(),
    // The head commit whose check runs report the gate. Defaults to the
    // retained commit; tests inject it explicitly.
    headSha = commit,
    sonar = new SonarVerifyClient(),
    baselineIssueKeys = new Set(),
    pollIntervalMs = PR_POLL_INTERVAL_MS,
    timeoutMs = PR_POLL_TIMEOUT_MS,
    sleep: sleepFn = sleep,
    now = Date.now,
    // Git operations go through injectable seams so tests never spawn git;
    // the default resolves git through src/bins.js (absolute path only).
    gitOps = createGitOps(resolveBinOnce("git"), () => writeAskpassScript(runsRoot)),
  } = options;

  const issueKey = issue.key;
  const branch = branchNameForIssueKey(issueKey);
  const log = (type, extra = {}) =>
    appendEvent({ type, runId, issueKey, branch, ...extra }, runsRoot);

  // The token must exist before anything is pushed or opened.
  const token = process.env.GITHUB_TOKEN;
  if (typeof token !== "string" || token.trim() === "") {
    log("publish.failed", { reason: "GITHUB_TOKEN is not set" });
    return { success: false, disposition: null, reason: "GITHUB_TOKEN is not set" };
  }

  const previous = getDisposition(issueKey, runsRoot);
  // A verified fix is final; a rejected one is never re-published.
  if (previous && previous.disposition === "verified") {
    log("publish.skipped", { reason: "already_verified" });
    return { success: true, disposition: "verified", reason: "already verified" };
  }
  if (previous && previous.disposition === "rejected") {
    log("publish.skipped", { reason: "previously_rejected" });
    return { success: false, disposition: "rejected", reason: "previously rejected" };
  }

  // Restart safety: an existing open PR for this branch is reused, never
  // duplicated. This check runs before any push or PR creation.
  let pullRequest = await github.findOpenPrByHead(branch);

  if (!pullRequest) {
    // Restart safety: the remote branch is checked first. A push only ever
    // happens when the branch is missing; it is never forced and never
    // touches main.
    const remoteHasBranch = await gitOps.remoteBranchExists(branch);
    if (!remoteHasBranch) {
      log("publish.push_started");
      const push = await gitOps.pushFixBranch(repoRoot, branch);
      if (push.exitCode !== 0) {
        const reason = `git push failed: ${push.stderr.trim()}`;
        log("publish.failed", { reason });
        return { success: false, disposition: null, reason };
      }
      log("publish.pushed", { commit });
    } else {
      log("publish.push_skipped", { reason: "remote branch already exists" });
    }

    const title = buildPrTitle({ rule: issue.rule, filePath: issue.filePath });
    const body = buildPrBody({
      issueKey,
      rule: issue.rule,
      filePath: issue.filePath,
      line: issue.line,
      passedChecks,
    });
    log("publish.pr_opening");
    try {
      pullRequest = await github.openPullRequest({
        title,
        body,
        head: branch,
        base: PR_BASE_BRANCH,
      });
    } catch (error) {
      const reason = `could not open pull request: ${error.message}`;
      log("publish.failed", { reason });
      return { success: false, disposition: null, reason };
    }
    if (!pullRequest || typeof pullRequest.number !== "number") {
      const reason = "pull request response carried no number";
      log("publish.failed", { reason });
      return { success: false, disposition: null, reason };
    }
    log("publish.pr_opened", { prNumber: pullRequest.number, title });
  } else {
    log("publish.pr_reused", { prNumber: pullRequest.number });
  }

  const prNumber = pullRequest.number;
  setDisposition(issueKey, "pr_open", { prNumber, branch, commit }, runsRoot);
  log("publish.disposition", { disposition: "pr_open", prNumber });

  const result = await waitForVerification({
    github,
    sonar,
    headSha,
    projectKey,
    prNumber,
    targetIssueKey: issueKey,
    baselineIssueKeys,
    pollIntervalMs,
    timeoutMs,
    sleep: sleepFn,
    now,
    log,
  });

  if (result.outcome === "verified") {
    setDisposition(issueKey, "verified", { prNumber, branch, commit }, runsRoot);
    log("publish.verified", { prNumber, gate: result.gate });
    log("publish.disposition", { disposition: "verified", prNumber });
    return { success: true, disposition: "verified", prNumber, reason: result.verdict.reason };
  }

  if (result.outcome === "unverified") {
    // Never accept on timeout: leave the PR open and record "unverified".
    setDisposition(issueKey, "unverified", { prNumber, branch, commit }, runsRoot);
    log("publish.unverified", { prNumber, reason: "verification timed out" });
    log("publish.disposition", { disposition: "unverified", prNumber });
    return {
      success: false,
      disposition: "unverified",
      prNumber,
      reason: "unverified: verification timed out",
    };
  }

  // Rejected: comment on the PR, close it, delete the remote branch.
  const comment = [
    `Night Shift closed this pull request: the retained fix did not verify.`,
    `Reason: ${result.verdict?.reason ?? "the SonarCloud check run did not complete successfully"}`,
    `Gate: ${result.gate ?? "not reported"}`,
  ].join("\n");
  try {
    await github.commentOnIssue(prNumber, comment);
    await github.closePullRequest(prNumber);
    await gitOps.deleteRemoteBranch(repoRoot, branch);
  } catch (error) {
    // Cleanup failures must not hide the rejection, but they are recorded.
    log("publish.cleanup_failed", { prNumber, reason: error.message });
  }
  setDisposition(
    issueKey,
    "rejected",
    { prNumber, branch, commit, reason: result.verdict?.reason ?? "the SonarCloud check run did not complete successfully" },
    runsRoot,
  );
  log("publish.rejected", {
    prNumber,
    reason: result.verdict?.reason ?? "the SonarCloud check run did not complete successfully",
  });
  log("publish.disposition", { disposition: "rejected", prNumber });
  return {
    success: false,
    disposition: "rejected",
    prNumber,
    reason: result.verdict?.reason ?? "the SonarCloud check run did not complete successfully",
  };
}


