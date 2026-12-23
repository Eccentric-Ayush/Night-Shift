import { randomInt } from "node:crypto";
import { reviewCandidate } from "./selector.js";
import {
  createRun,
  readState,
  updatePhase,
  appendEvent,
  readEvents,
  runDir,
  sessionIdForRun,
  writeHandoff,
} from "./ledger.js";
import { fixIssue, loadFixerConfig } from "./fixer.js";
import { publishFix, branchNameForIssueKey } from "./publisher.js";
import { GitHubClient } from "./github-client.js";
import { getDisposition } from "./dispositions.js";
import {
  fetchSonarIssues,
  isEligibleIssue,
  rankIssues,
  loadProjectKey,
  ALLOWED_RULES,
  EXCLUDED_IMPACTS,
} from "./sonar-client.js";

export const DEFAULT_POLL_INTERVAL_MS = 15 * 60 * 1000;

export function createRunId() {
  return `run-${Date.now()}-${randomInt(0, 36 ** 6).toString(36).padStart(6, "0")}`;
}

export function getPollIntervalMs() {
  const env = process.env.POLL_INTERVAL_MS;
  if (env) return Number(env);
  return DEFAULT_POLL_INTERVAL_MS;
}

export async function runScheduler(options = {}) {
  const {
    runsRoot = "runs",
    sonarClient = fetchSonarIssues,
    projectKey = loadProjectKey(),
    branch = "main",
    token,
    pollIntervalMs = getPollIntervalMs(),
    maxCycles = 1,
    fix = defaultFixRunner,
  } = options;

  const runId = createRunId();
  createRun(runId, runsRoot);
  if (typeof options.onRunCreated === "function") options.onRunCreated(runId);

  let cycles = 0;
  while (cycles < maxCycles) {
    await processCycle(runId, runsRoot, sonarClient, projectKey, branch, token, { ...options, fix });
    cycles++;
    if (cycles >= maxCycles) break;
    await sleep(pollIntervalMs);
  }

  return runId;
}

export async function processCycle(
  runId,
  runsRoot,
  sonarClient,
  projectKey,
  branch,
  token,
  options = {},
) {
  const runFix = options.fix ?? defaultFixRunner;
  updatePhase(runId, "selected", runsRoot);

  const issues = await sonarClient(projectKey, branch, token);
  const eligible = issues.filter(isEligibleIssue);
  const ranked = rankIssues(eligible);

  for (const issue of ranked) {
    const issueKey = issue.key;

    // Step 4b: a persisted disposition (pr_open, verified, rejected or
    // unverified) ends the issue's lifecycle; the scheduler never revisits
    // it. Issues no longer present in SonarQube simply never appear here;
    // their absence is treated as already fixed, not as a failure.
    const disposition = getDisposition(issueKey, runsRoot);
    if (disposition) {
      appendEvent(
        { type: "issue.skipped", runId, issueKey, reason: `disposition_${disposition.disposition}` },
        runsRoot
      );
      continue;
    }

    // Also skip issues whose file already has an open fix PR elsewhere, so
    // two fixes never conflict on the same file.
    if (await hasOpenFixPrForFile(issue, ranked, options)) {
      appendEvent(
        { type: "issue.skipped", runId, issueKey, reason: "open_fix_pr_on_file" },
        runsRoot
      );
      continue;
    }

    const attemptCount = countAttemptsForIssue(runId, runsRoot, issueKey);

    if (attemptCount >= 2) {
      appendEvent(
        { type: "issue.skipped", runId, issueKey, reason: "max_attempts_exceeded" },
        runsRoot
      );
      continue;
    }
  const review = options.reviewCandidate ??
    (runFix === defaultFixRunner && !options.spawnTirion
      ? reviewCandidate
      : null);

  if (review) {
    let verdict;

    try {
      verdict = await review(issue, options);

      if (
        !verdict?.omegaRunId ||
        !["APPROVE", "REJECT"].includes(verdict.decision) ||
        verdict.approved !== (verdict.decision === "APPROVE")
      ) {
        throw new Error("Invalid selector verdict");
      }
    } catch {
      appendEvent({
        type: "selector.failed",
        runId,
        issueKey,
        reason: "Omega review unavailable",
      }, runsRoot);

      updatePhase(runId, "selector_failed", runsRoot);
      return;
    }

    appendEvent({
      type: "selector.reviewed",
      runId,
      issueKey,
      decision: verdict.decision,
      omegaRunId: verdict.omegaRunId,
    }, runsRoot);

    if (options.signal?.aborted) return;

    if (!verdict.approved) {
      appendEvent({
        type: "issue.skipped",
        runId,
        issueKey,
        reason: "selector_rejected",
      }, runsRoot);

      continue;
    }
  }
    const attemptNumber = attemptCount + 1;
    updatePhase(runId, "fixing", runsRoot, { currentIssueKey: issueKey });
    const result = await runFix(runId, runsRoot, issue, attemptNumber, options);
    if (result.interrupted || options.signal?.aborted) {
      return;
    }

    if (result.success) {
      updatePhase(runId, "retained", runsRoot);
      // Step 4b: the Fixer retained a commit; publish it unless this run
      // injected a publisher stub (tests do).
      if (options.publish !== false && result.commit) {
        const manifest = buildManifest(
          runId,
          issue,
          attemptNumber,
          options.baseCommit
        );

        const publishResult = await runPublish(
          runId,
          runsRoot,
          manifest.issue,
          result.commit,
          options
        );
        if (publishResult.disposition === "verified") {
          return;
        }
      }
      return;
    } else if (result.configError) {
      // A missing base commit is a configuration error, not a failed attempt:
      // it never counts toward the two-attempt limit and never skips the
      // issue. A later cycle retries it once the base commit resolves.
    } else if (attemptNumber >= 2) {
      // After second failure, skip the issue
      appendEvent(
        { type: "issue.skipped", runId, issueKey, reason: "max_attempts_exceeded" },
        runsRoot
      );
      updatePhase(runId, "skipped", runsRoot, { lastFailureReason: result.reason });
    } else {
      updatePhase(runId, "skipped", runsRoot, { lastFailureReason: result.reason });
    }
  }

  updatePhase(runId, "no_candidate", runsRoot);
}

export function countAttemptsForIssue(runId, runsRoot, issueKey) {
  const events = readEvents(runId, runsRoot);
  let count = 0;
  for (const event of events) {
    if (event.type === "fix.attempted" && event.issueKey === issueKey) {
      count++;
    }
  }
  return count;
}

// Resolves the publisher used after a retained fix. Tests inject their own
// publish implementation (options.publishFix); the default resolves the real
// GitHub client lazily so a scheduler run without GITHUB_TOKEN set still
// fetches issues without touching GitHub at all.
async function runPublish(runId, runsRoot, issue, commit, options) {
  const publish = options.publishFix ?? defaultPublishFix;
  const github =
    options.github ??
    new GitHubClient({ repo: options.githubRepo });
  return publish({
    runId,
    runsRoot,
    issue,
    commit,
    repoRoot: options.repoRoot ?? process.cwd(),
    projectKey: options.projectKey ?? loadProjectKey(),
    passedChecks: options.passedChecks ?? ["npm test"],
    github,
    ...(options.sonar ? { sonar: options.sonar } : {}),
    ...(options.baselineIssueKeys
      ? { baselineIssueKeys: options.baselineIssueKeys }
      : {}),
    ...(options.pollIntervalMs ? { pollIntervalMs: options.pollIntervalMs } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
}

async function defaultPublishFix(publishOptions) {
  return publishFix(publishOptions);
}

// True when another ranked issue targeting the same file already has an
// open fix PR. The ranked list covers every candidate this cycle, so the
// GitHub API is only asked when a same-file sibling exists. Without an
// injected client a real one is built lazily; a failed lookup (for example
// a missing GITHUB_TOKEN) is treated as "no open PR" so scheduling never
// stalls on the check. The token never leaves the client's headers.
async function hasOpenFixPrForFile(issue, ranked, options) {
  let github = options.github;
  if (!github) {
    try {
      github = new GitHubClient({ repo: options.githubRepo });
    } catch {
      return false;
    }
  }
  if (!github || typeof github.findOpenPrByHead !== "function") return false;
  for (const sibling of ranked) {
    if (sibling === issue || sibling.key === issue.key) continue;
    if (siblingFilePath(sibling) !== issueFilePath(issue)) continue;
    const branch = branchNameForIssueKey(sibling.key);
    try {
      const pr = await github.findOpenPrByHead(branch);
      if (pr) return true;
    } catch {
      // A failed lookup must not block the cycle; treat it as no open PR.
    }
  }
  return false;
}

function issueFilePath(issue) {
  return String(issue.component ?? "").replace(/^[^:]+:/, "");
}

function siblingFilePath(issue) {
  return issueFilePath(issue);
}

export function buildManifest(runId, issue, attemptNumber, baseCommit) {
  return {
    schemaVersion: 1,
    runId,
    phase: "selected",
    issue: {
      key: issue.key,
      rule: issue.rule,
      severity: issue.severity ?? null,
      type: issue.type ?? null,
      filePath: issue.component?.replace(/^[^:]+:/, ""),
      line: issue.line ?? null,
      message: issue.message ?? "",
    },
    baseCommit: baseCommit ?? null,
    sessionId: sessionIdForRun(runId),
    attempts: attemptNumber,
    requiredChecks: ["npm test"],
    createdAt: new Date().toISOString(),
  };
}

async function defaultFixRunner(runId, runsRoot, issue, attemptNumber, options) {
  return attemptFix(runId, runsRoot, issue, attemptNumber, options);
}

export async function attemptFix(runId, runsRoot, issue, attemptNumber, options = {}) {
  const {
    repoRoot = process.cwd(),
    baseCommit = null,
    config = loadFixerConfig(),
    // Undefined unless overridden, so the fixer resolves tirion lazily via
    // src/bins.js (NS_TIRION_BIN or the fixed directories) only when the
    // default spawner runs; injected test spawners need no real tirion.
    tirionCommand,
    spawnTirion,
    checkRunners,
    sleep,
  } = options;
  const manifest = buildManifest(runId, issue, attemptNumber, baseCommit);
  writeHandoff(manifest, runsRoot);
  updatePhase(runId, "handoff_written", runsRoot, {
    currentIssueKey: issue.key,
  });
  return fixIssue({
    manifest,
    repoRoot,
    runsRoot,
    config,
    tirionCommand,
    ...(spawnTirion ? { spawnTirion } : {}),
    ...(checkRunners ? { checkRunners } : {}),
    ...(sleep ? { sleep } : {}),
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}