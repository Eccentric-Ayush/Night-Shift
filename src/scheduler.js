import { randomInt } from "node:crypto";
import {
  createRun,
  readState,
  updatePhase,
  appendEvent,
  readEvents,
  runDir,
  sessionIdForRun,
} from "./ledger.js";
import { fixIssue, loadFixerConfig } from "./fixer.js";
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
    const attemptCount = countAttemptsForIssue(runId, runsRoot, issueKey);

    if (attemptCount >= 2) {
      appendEvent(
        { type: "issue.skipped", runId, issueKey, reason: "max_attempts_exceeded" },
        runsRoot
      );
      continue;
    }

    const attemptNumber = attemptCount + 1;
    updatePhase(runId, "fixing", runsRoot, { currentIssueKey: issueKey });
    const result = await runFix(runId, runsRoot, issue, attemptNumber, options);

    if (result.success) {
      updatePhase(runId, "retained", runsRoot);
      return;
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