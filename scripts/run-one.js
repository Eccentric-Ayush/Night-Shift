#!/usr/bin/env node
// Run exactly one fix: pick the first eligible SonarQube issue from the
// scheduler's ranking, write the handoff manifest to the ledger, invoke the
// Fixer (src/fixer.js) once, and print the outcome. Read-only against
// SonarQube: it never pushes, opens pull requests, or writes back to the
// SonarQube API.
import { pathToFileURL } from "node:url";

import { resolveBinOnce } from "../src/bins.js";
import { createRun, updatePhase, writeHandoff } from "../src/ledger.js";
import { branchNameForIssueKey, fixIssue, loadFixerConfig, runCapture } from "../src/fixer.js";
import { buildManifest, createRunId } from "../src/scheduler.js";
import { fetchSonarIssues, isEligibleIssue, loadProjectKey, rankIssues } from "../src/sonar-client.js";

const SONAR_BRANCH = "main";
const FIX_ATTEMPT_NUMBER = 1;

// Reads the HEAD commit through the shared launcher. Git is started by
// absolute path (never a bare name); a missing git fails with a clear message
// naming NS_GIT_BIN. A repo without any commit still yields null.
export async function getCurrentCommit() {
  // Resolved outside the try: a missing git must fail with the clear error
  // naming NS_GIT_BIN instead of being swallowed into null.
  const gitBin = resolveBinOnce("git");
  let result;
  try {
    result = await runCapture(gitBin, ["rev-parse", "HEAD"]);
  } catch {
    return null;
  }
  if (result.exitCode !== 0) return null;
  return result.stdout.trim();
}

export async function runOne({
  runsRoot = "runs",
  sonarClient = fetchSonarIssues,
  projectKey = loadProjectKey(),
  branch = SONAR_BRANCH,
  token = process.env.SONAR_TOKEN,
  runId = createRunId(),
  repoRoot = process.cwd(),
  // Resolved lazily below: a default parameter would run at call time and is
  // not a valid async expression.
  baseCommit = null,
  spawnTirion,
  checkRunners,
  sleep,
} = {}) {
  const resolvedBaseCommit = baseCommit ?? (await getCurrentCommit());
  createRun(runId, runsRoot);
  updatePhase(runId, "selected", runsRoot);

  const issues = await sonarClient(projectKey, branch, token);
  const ranked = rankIssues(issues.filter(isEligibleIssue));
  const issue = ranked[0];
  if (!issue) {
    updatePhase(runId, "no_candidate", runsRoot);
    console.log("No eligible issue found; nothing to fix.");
    return { runId, issue: null, branch: null, result: { success: false, reason: "no eligible issue" } };
  }

  const branchName = branchNameForIssueKey(issue.key);
  const manifest = buildManifest(runId, issue, FIX_ATTEMPT_NUMBER, resolvedBaseCommit);
  writeHandoff(manifest, runsRoot);

  const result = await fixIssue({
    manifest,
    repoRoot,
    runsRoot,
    config: loadFixerConfig(),
    ...(spawnTirion ? { spawnTirion } : {}),
    ...(checkRunners ? { checkRunners } : {}),
    ...(sleep ? { sleep } : {}),
  });

  // The raw SonarQube issue carries component/line; the manifest maps them to
  // filePath/line, which is what the outcome line must print.
  printOutcome({ runId, branch: branchName, issue: manifest.issue, result });
  return { runId, issue, branch: branchName, result };
}

function printOutcome({ runId, branch, issue, result }) {
  console.log(`Run id: ${runId}`);
  console.log(`Branch: ${branch}`);
  console.log(`Issue: ${issue.key} (${issue.rule}) ${issue.filePath}:${issue.line ?? "?"}`);
  const detail = result.success ? `success — ${result.reason}` : `failure — ${result.reason}`;
  const commit = result.commit ? ` (${result.commit})` : "";
  console.log(`Outcome: ${detail}${commit}`);
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  runOne().catch((error) => {
    console.error(`run-one failed: ${error.message}`);
    process.exitCode = 1;
  });
}