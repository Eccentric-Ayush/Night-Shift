#!/usr/bin/env node
// Run exactly one fix: pick the first eligible SonarQube issue from the
// scheduler's ranking, write the handoff manifest to the ledger, invoke the
// Fixer (src/fixer.js) once, publish the retained fix through the Publisher
// (src/publisher.js), and print the outcome plus the PR URL and the final
// disposition. Read-only against SonarQube: it never writes back to the
// SonarQube API. Safety rules live in the publisher: never merge, never
// force-push, never log the token; git is only launched through src/bins.js.
import { pathToFileURL } from "node:url";

import { resolveBinOnce } from "../src/bins.js";
import { createRun, updatePhase, writeHandoff } from "../src/ledger.js";
import { branchNameForIssueKey, fixIssue, loadFixerConfig, runCapture } from "../src/fixer.js";
import { getDisposition } from "../src/dispositions.js";
import { publishFix } from "../src/publisher.js";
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
  // Publisher seam: tests inject fake GitHub/Sonar clients or a stub. The
  // default resolves the real publisher only after a retained fix, so a run
  // with no candidate or a failed fix never touches GitHub at all.
  publish,
  publishOptions = {},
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

  // Step 4b: a retained fix is published through the Publisher. Without a
  // retained commit there is nothing to push or verify.
  let publication = null;
  if (result.success && result.commit) {
    const runPublish = publish ?? publishFix;
    publication = await runPublish({
      issue: manifest.issue,
      commit: result.commit,
      repoRoot,
      runsRoot,
      runId,
      projectKey,
      ...publishOptions,
      ...(sleep ? { sleep } : {}),
    });
  }

  // The raw SonarQube issue carries component/line; the manifest maps them to
  // filePath/line, which is what the outcome line must print.
  printOutcome({ runId, branch: branchName, issue: manifest.issue, result });
  if (publication) {
    printPublication({ issueKey: issue.key, publication, runsRoot });
  }
  return { runId, issue, branch: branchName, result, publication };
}

function printOutcome({ runId, branch, issue, result }) {
  console.log(`Run id: ${runId}`);
  console.log(`Branch: ${branch}`);
  console.log(`Issue: ${issue.key} (${issue.rule}) ${issue.filePath}:${issue.line ?? "?"}`);
  const detail = result.success ? `success — ${result.reason}` : `failure — ${result.reason}`;
  const commit = result.commit ? ` (${result.commit})` : "";
  console.log(`Outcome: ${detail}${commit}`);
}

// The PR URL is rebuilt from the repo slug and the recorded PR number; the
// publisher never returns one. The disposition falls back to the persisted
// file when the publication result carries none (for example a missing
// GITHUB_TOKEN). Neither line ever contains a token.
function printPublication({ issueKey, publication, runsRoot }) {
  if (publication.prNumber) {
    console.log(`PR URL: ${prUrlForIssue(issueKey, publication.prNumber)}`);
  } else {
    console.log(`PR URL: none (${publication.reason})`);
  }
  const disposition = publication.disposition ?? getDisposition(issueKey, runsRoot)?.disposition;
  console.log(`Disposition: ${disposition ?? "unverified"}`);
}

function prUrlForIssue(issueKey, prNumber) {
  const slug = process.env.NS_GITHUB_REPO ?? "Eccentric-Ayush/Night-Shift";
  return `https://github.com/${slug}/pull/${prNumber}`;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  runOne().catch((error) => {
    console.error(`run-one failed: ${error.message}`);
    process.exitCode = 1;
  });
}