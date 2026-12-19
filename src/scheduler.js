import { randomInt } from "node:crypto";
import {
  createRun,
  readState,
  updatePhase,
  appendEvent,
  readEvents,
  runDir,
} from "./ledger.js";
import {
  fetchSonarIssues,
  isEligibleIssue,
  rankIssues,
  loadProjectKey,
  ALLOWED_RULES,
  EXCLUDED_IMPACTS,
} from "./sonar-client.js";

export const DEFAULT_POLL_INTERVAL_MS = 15 * 60 * 1000;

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
  } = options;

  const runId = `run-${Date.now()}-${randomInt(0, 36 ** 6).toString(36).padStart(6, "0")}`;
  createRun(runId, runsRoot);

  let cycles = 0;
  while (cycles < maxCycles) {
    await processCycle(runId, runsRoot, sonarClient, projectKey, branch, token);
    cycles++;
    if (cycles >= maxCycles) break;
    await sleep(pollIntervalMs);
  }

  return runId;
}

export async function processCycle(runId, runsRoot, sonarClient, projectKey, branch, token) {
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
    const result = await attemptFix(runId, runsRoot, issue, attemptNumber);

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

export async function attemptFix(runId, runsRoot, issue, attemptNumber) {
  appendEvent(
    {
      type: "fix.attempted",
      runId,
      issueKey: issue.key,
      attempt: attemptNumber,
      rule: issue.rule,
      filePath: issue.component?.replace(/^[^:]+:/, ""),
      line: issue.line,
    },
    runsRoot
  );

  const reason = "not implemented";
  appendEvent(
    { type: "fix.failed", runId, issueKey: issue.key, attempt: attemptNumber, reason },
    runsRoot
  );

  return { success: false, reason };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}