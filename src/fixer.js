import { spawn } from "node:child_process";
import { spawnViaOmega } from "./omega.js";
import { randomInt, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";

import { appendEvent, readEvents, sessionIdForRun, updatePhase } from "./ledger.js";
import { resolveBinOnce, runCapture } from "./bins.js";

// Re-exported so existing importers (run-one script, tests) keep pulling the
// shared launcher from the fixer; the definition now lives in src/bins.js.
export { runCapture } from "./bins.js";

export const DEFAULT_TIRION_PROFILE = "openai_compatible";
export const DEFAULT_TIRION_MODEL = "qwen/qwen4-35b-a3b";
export const DEFAULT_TIRION_TIMEOUT_SECONDS = 600;
export const DEFAULT_FALLBACK_MODELS = Object.freeze([
  "minimaxai/minimax-m3.1-flash",
  "moonshotai/kimi-k3.1-pro",
]);
export const MAX_ATTEMPTS_PER_MODEL = 3;
// Documented Tirion exit codes (tirion --help): 2 usage error, 3 not found,
// 75 provider failure, 130 interrupted, 143 timeout. Any other non-zero
// exit is a failed attempt.
export const USAGE_EXIT_CODE = 2;
export const NOT_FOUND_EXIT_CODE = 3;
export const PROVIDER_EXIT_CODE = 75;
export const INTERRUPTED_EXIT_CODE = 130;
export const TIMEOUT_EXIT_CODE = 143;
export const WORKTREES_DIR = "worktrees";

// Exit 75 is Tirion's provider-failure code. Exit 143 is a timeout and is
// classified separately, as a failed attempt. Usage errors and not-found
// failures abort the run outright: they never retry and never switch models.
const PROVIDER_FAILURE_EXIT_CODES = new Set([75]);
const TRANSIENT_TEXT_MARKERS = [
  "http 400",
  "http 429",
  "status 400",
  "status 429",
  "http 500",
  "http 502",
  "http 503",
  "http 504",
  "internal server error",
  "bad gateway",
  "service unavailable",
  "gateway timeout",
  "degraded",
  "rate limit",
  "rate-limit",
  "ratelimit",
  "too many requests",
];
const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30000;
const GIT_TIMEOUT_MS = 60000;
const CHECK_TIMEOUT_MS = 300000;

function parseTimeoutSeconds(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

function parseFallbackModels(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const models = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (models.length === 0) return null;
  return models;
}

export function loadFixerConfig(env = process.env) {
  const profile =
    typeof env.NS_TIRION_PROFILE === "string" && env.NS_TIRION_PROFILE.trim() !== ""
      ? env.NS_TIRION_PROFILE.trim()
      : DEFAULT_TIRION_PROFILE;
  const model =
    typeof env.NS_TIRION_MODEL === "string" && env.NS_TIRION_MODEL.trim() !== ""
      ? env.NS_TIRION_MODEL.trim()
      : DEFAULT_TIRION_MODEL;
  const timeoutSeconds =
    parseTimeoutSeconds(env.NS_TIRION_TIMEOUT) ?? DEFAULT_TIRION_TIMEOUT_SECONDS;
  const fallbackModels = parseFallbackModels(env.NS_TIRION_FALLBACK_MODELS) ?? [
    ...DEFAULT_FALLBACK_MODELS,
  ];
  return { profile, model, timeoutSeconds, fallbackModels };
}

export function buildTirionArgs({
  worktreeDir,
  sessionId,
  prompt,
  config,
  resultFile,
  resumeExisting = false,
}) {
  const args = [
    "--cd",
    worktreeDir,
    "--session-id",
    sessionId,
  ];
  if (resumeExisting) args.push("--resume-existing");
  args.push(
    "--prompt",
    prompt,
    "--prompt-permission-mode",
    "fail-on-ask",
    "--timeout",
    String(config.timeoutSeconds),
    "--no-subagents",
    "--format",
    "result-json",
    "--result-file",
    resultFile,
    "--build-provider-profile",
    config.profile,
    "--build-base-model",
    config.model,
  );
  return args;
}

// Keeps the tail of Tirion's stderr so events.jsonl shows the cause without
// flooding the ledger with full output.
function stderrTail(stderr, limit = 500) {
  const text = String(stderr ?? "").trim();
  if (text.length <= limit) return text;
  return text.slice(text.length - limit);
}

function hasTransientMarker(text) {
  const haystack = text.toLowerCase();
  for (const marker of TRANSIENT_TEXT_MARKERS) {
    if (haystack.includes(marker)) return true;
  }
  return false;
}


export function classifyTirionResult({ exitCode, stdout, stderr, timedOut }) {
  if (timedOut || exitCode === TIMEOUT_EXIT_CODE) {
    return { kind: "failed_attempt", reason: "timeout" };
  }

  if (exitCode === 0) {
    return { kind: "ran", reason: null };
  }

  if (exitCode === USAGE_EXIT_CODE) {
    return {
      kind: "usage_error",
      reason: `tirion usage error (exit ${USAGE_EXIT_CODE})`,
    };
  }

  if (exitCode === NOT_FOUND_EXIT_CODE) {
    return {
      kind: "not_found",
      reason: `tirion not found (exit ${NOT_FOUND_EXIT_CODE})`,
    };
  }

  if (exitCode === INTERRUPTED_EXIT_CODE) {
    return {
      kind: "interrupted",
      reason: `tirion interrupted (exit ${INTERRUPTED_EXIT_CODE})`,
    };
  }

  const text = `${stdout ?? ""}\n${stderr ?? ""}`;

  if (
    PROVIDER_FAILURE_EXIT_CODES.has(exitCode) ||
    hasTransientMarker(text)
  ) {
    return {
      kind: "transient",
      reason: `provider error (exit ${exitCode})`,
    };
  }

  const detail = text.trim();

  return {
    kind: "failed_attempt",
    reason: `tirion exited with code ${exitCode}: ${detail}`,
  };
}

export function buildPromptText(issue) {
  const lines = [
    `Fix SonarQube issue ${issue.key}.`,
    `File: ${issue.filePath}`,
    `Line: ${issue.line}`,
    `Rule: ${issue.rule}`,
    `Message: ${issue.message}`,
    "",
    "Requirements:",
    "- Make the smallest fix that resolves this issue.",
    "- Edit only the named file.",
    "- Add no dependencies.",
    "- Do not run commands other than the ones needed for the fix.",
    "- Ask no questions.",
  ];
  return lines.join("\n");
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

// Launches git through its absolute path: bare names resolved through PATH
// are rejected by static analysis (see src/bins.js). Resolved once and reused.
async function git(args, options = {}) {
  return runCapture(resolveBinOnce("git"), args, options);
}

// Launches git in a specific repository directory through the same shared
// launcher. Exported so the night-run script reuses the same launch path
// instead of duplicating it: every git invocation goes through an absolute
// path resolved by src/bins.js.
export async function gitAt(repoRoot, args, options = {}) {
  return runCapture(resolveBinOnce("git"), ["-C", repoRoot, ...args], options);
}

// Drops stale worktree records whose directories are gone (see
// pruneWorktrees below for the full cleanup). Exported for the night-run
// script, which prunes before creating any worktree.
export function worktreePrune(repoRoot) {
  return gitAt(repoRoot, ["worktree", "prune"]);
}

async function defaultSpawnTirion(command, args, options = {}) {
  return spawnViaOmega(command, args, options);
}

function backoffDelayMs(attempt) {
  const capped = Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
  const half = Math.ceil(capped / 2);
  return half + randomInt(0, half + 1);
}

function worktreePathFor(repoRoot, issueKey) {
  const branch = branchNameForIssueKey(issueKey);
  return path.join(repoRoot, WORKTREES_DIR, branch);
}

// runsRoot may be absolute (tests) or repo-relative (production "runs").
function resolveRunsRoot(repoRoot, runsRoot) {
  return path.isAbsolute(runsRoot) ? runsRoot : path.join(repoRoot, runsRoot);
}

function findRetainedEvent(runId, runsRoot, issueKey) {
  const events = readEvents(runId, runsRoot);
  for (const event of events) {
    if (
      event.type === "fix.retained" &&
      event.issueKey === issueKey &&
      typeof event.commit === "string" &&
      event.commit !== ""
    ) {
      return event;
    }
  }
  return null;
}

// A retained fix must not be repeated: the ledger event alone is not enough,
// the commit has to still exist and hold the issue key after a restart.
async function findRetainedCommit(runId, runsRoot, issueKey, repoRoot) {
  const event = findRetainedEvent(runId, runsRoot, issueKey);
  if (!event) return null;
  const verify = await git([
    "-C",
    repoRoot,
    "log",
    "-1",
    "--format=%H%n%s",
    event.commit,
  ]);
  if (verify.exitCode !== 0) return null;
  const [sha, subject] = verify.stdout.trim().split("\n");
  if (!subject || !subject.includes(issueKey)) return null;
  return sha;
}

// Restart safety: a stale worktree left behind by an interrupted run must
// never make the next worktree creation fail. Pruning first drops worktree
// records whose directories are gone; a registered worktree that still
// exists is removed the same way the rollback path removes it. Exported so
// the night-run script can prune before creating any worktree.
export async function pruneWorktrees(repoRoot) {
  await gitAt(repoRoot, ["worktree", "prune"]);
}

async function removeWorktree(repoRoot, worktreePath) {
  await git(["-C", repoRoot, "worktree", "remove", "--force", worktreePath]);
}

// The ledger is the source of truth for a retained fix: fixIssue returns
// before this point whenever a retained commit exists. When the target fix
// branch nevertheless exists here, it is leftover from an earlier failed or
// interrupted run: the stale worktree and the branch are removed first, so a
// restart never fails because of leftover state. Branch deletion uses
// --force, which never touches the checked-out branch, main or any remote.
async function removeStaleBranch(repoRoot, worktreePath, branch) {
  const show = await git(["-C", repoRoot, "rev-parse", "--verify", "--quiet", branch]);
  if (show.exitCode !== 0) return;
  if (existsSync(worktreePath)) {
    await removeWorktree(repoRoot, worktreePath);
  }
  await git(["-C", repoRoot, "branch", "-D", "--force", branch]);
}

async function addWorktree(repoRoot, worktreePath, branch, baseCommit, runsRoot) {
  const worktreesRoot = path.join(repoRoot, runsRoot, WORKTREES_DIR);
  mkdirSync(worktreesRoot, { recursive: true });
  await pruneWorktrees(repoRoot);
  await removeStaleBranch(repoRoot, worktreePath, branch);
  if (existsSync(worktreePath)) {
    rmSync(worktreePath, { recursive: true, force: true });
  }
  const add = await git([
    "-C",
    repoRoot,
    "worktree",
    "add",
    "-b",
    branch,
    worktreePath,
    baseCommit,
  ]);
  if (add.exitCode !== 0) {
    return { ok: false, reason: `git worktree add failed: ${add.stderr.trim()}` };
  }
  return { ok: true, createdBranch: true };
}

async function listChangedFiles(worktreePath) {
  const unstaged = await git(["-C", worktreePath, "diff", "--name-only"], {
    cwd: worktreePath,
  });
  const staged = await git(["-C", worktreePath, "diff", "--cached", "--name-only"], {
    cwd: worktreePath,
  });
  const untracked = await git(
    ["-C", worktreePath, "ls-files", "--others", "--exclude-standard"],
    { cwd: worktreePath },
  );
  if (unstaged.exitCode !== 0 || staged.exitCode !== 0 || untracked.exitCode !== 0) {
    return { ok: false, reason: "could not list changed files" };
  }
  const files = new Set();
  for (const line of `${unstaged.stdout}\n${staged.stdout}\n${untracked.stdout}`.split("\n")) {
    const file = line.trim();
    if (file !== "") files.add(file);
  }
  return { ok: true, files: [...files] };
}

function checkRunner(command, args) {
  return () => runCapture(resolveBinOnce(command), args, { timeoutMs: CHECK_TIMEOUT_MS });
}

const DEFAULT_CHECK_RUNNERS = Object.freeze({
  "npm test": checkRunner("npm", ["test"]),
});

async function runRequiredChecks(worktreePath, checks, runners) {
  for (const check of checks) {
    const runner = runners[check];
    if (!runner) {
      return { ok: false, reason: `unknown required check: ${check}` };
    }
    const result = await runner();
    if (result.exitCode !== 0) {
      const output = `${result.stdout}\n${result.stderr}`.trim();
      const tail = output.split("\n").slice(-5).join("\n");
      return { ok: false, reason: `check ${check} failed: ${tail}` };
    }
  }
  return { ok: true };
}

async function commitFix(worktreePath, issueKey) {
  const add = await git(["-C", worktreePath, "add", "-A"], { cwd: worktreePath });
  if (add.exitCode !== 0) {
    return { ok: false, reason: `git add failed: ${add.stderr.trim()}` };
  }
  const message = `Fix ${issueKey}: minimal fix for ${issueKey} (night-shift quality gate)`;
  // Identity flags keep the commit working in sandboxes without a global git
  // identity; -C paths above make this deterministic regardless of cwd.
  const commit = await git(
    [
      "-C",
      worktreePath,
      "-c",
      "user.name=Night Shift Fixer",
      "-c",
      "user.email=night-shift@localhost",
      "commit",
      "-m",
      message,
    ],
    { cwd: worktreePath },
  );
  if (commit.exitCode !== 0) {
    const detail = `${commit.stderr}\n${commit.stdout}`.trim();
    return { ok: false, reason: `git commit failed: ${detail}` };
  }
  const rev = await git(["-C", worktreePath, "rev-parse", "HEAD"], {
    cwd: worktreePath,
  });
  return { ok: true, commit: rev.stdout.trim() };
}

async function discardWorktree(repoRoot, worktreePath, branch) {
  await git(["-C", repoRoot, "worktree", "remove", "--force", worktreePath]);
  await git(["-C", repoRoot, "branch", "-D", branch]);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function verifyCandidate({ worktreePath, issue, checks, runners }) {
  const listed = await listChangedFiles(worktreePath);
  if (!listed.ok) return { ok: false, reason: listed.reason };
  for (const file of listed.files) {
    if (file !== issue.filePath) {
      return { ok: false, reason: `diff touches ${file}; only ${issue.filePath} may change` };
    }
  }
  if (!listed.files.includes(issue.filePath)) {
    return { ok: false, reason: `tirion made no change to ${issue.filePath}` };
  }
  const diffCheck = await git(["-C", worktreePath, "diff", "--check"], {
    cwd: worktreePath,
  });
  if (diffCheck.exitCode !== 0) {
    return { ok: false, reason: `git diff --check failed: ${diffCheck.stdout.trim()}` };
  }
  const checksResult = await runRequiredChecks(worktreePath, checks, runners);
  if (!checksResult.ok) return { ok: false, reason: checksResult.reason };
  return { ok: true };
}

export async function fixIssue(options = {}) {
  const {
    manifest,
    repoRoot = process.cwd(),
    runsRoot = "runs",
    config = loadFixerConfig(),
    // Left undefined so tirion is only resolved (from NS_TIRION_BIN or the
    // fixed directories) when the default spawner actually runs: injected
    // test spawners must not need a real tirion on disk.
    tirionCommand,
    spawnTirion = defaultSpawnTirion,
    checkRunners = DEFAULT_CHECK_RUNNERS,
    sleep: sleepFn = sleep,
  } = options;
  const usesDefaultSpawner = spawnTirion === defaultSpawnTirion;

  const { runId, issue, baseCommit } = manifest;
  const issueKey = issue.key;
  const branch = branchNameForIssueKey(issueKey);
  const resolvedRunsRoot = resolveRunsRoot(repoRoot, runsRoot);
  const worktreePath = worktreePathFor(repoRoot, issueKey);
  const resultFile = path.join(resolvedRunsRoot, runId, "tirion-result.json");
  mkdirSync(path.join(resolvedRunsRoot, runId), { recursive: true });

  appendEvent({ type: "fix.started", runId, issueKey, branch }, runsRoot);

  const retained = await findRetainedCommit(runId, runsRoot, issueKey, repoRoot);
  if (retained) {
    appendEvent(
      {
        type: "fix.skipped",
        runId,
        issueKey,
        reason: "already_retained",
        commit: retained,
      },
      runsRoot,
    );
    return { success: true, reason: "already retained", commit: retained };
  }

  // A manifest without a base commit is a configuration error, not a failed
  // attempt: the loop resolves one before every cycle (see the night-run
  // script), so it can only appear when that resolution failed. It is recorded
  // as config_error and returned with configError set, so the scheduler never
  // counts it toward the two-attempt limit and never marks the issue skipped.
  if (typeof baseCommit !== "string" || baseCommit.trim() === "") {
    appendEvent(
      { type: "fix.config_error", runId, issueKey, reason: "base commit not found" },
      runsRoot,
    );
    return { success: false, reason: "base commit not found", configError: true };
  }

  const baseCheck = await git([
    "-C",
    repoRoot,
    "rev-parse",
    "--verify",
    `${baseCommit}^{commit}`,
  ]);
  if (baseCheck.exitCode !== 0) {
    appendEvent(
      { type: "fix.failed", runId, issueKey, reason: "base commit not found" },
      runsRoot,
    );
    return { success: false, reason: "base commit not found" };
  }

  updatePhase(runId, "fixing", runsRoot, { currentIssueKey: issueKey });

  // Restart safety: the worktree add prunes stale records first and removes a
  // leftover worktree and branch whenever the branch exists without a
  // retained commit in the ledger (a retained commit returned above).
  const worktree = await addWorktree(repoRoot, worktreePath, branch, baseCommit, runsRoot);
  if (!worktree.ok) {
    appendEvent({ type: "fix.failed", runId, issueKey, reason: worktree.reason }, runsRoot);
    return { success: false, reason: worktree.reason };
  }
  appendEvent(
    { type: "fix.worktree_created", runId, issueKey, branch, path: worktreePath },
    runsRoot,
  );

  const prompt = buildPromptText(issue);
  const sessionPrefix = manifest.sessionId ?? sessionIdForRun(runId);
  const models = [config.model, ...config.fallbackModels];
  let modelIndex = 0;
  let attemptsOnModel = 0;
  let consecutiveTransient = 0;
  let totalAttempts = Math.max(0, (manifest.attempts ?? 1) - 1);

  while (modelIndex < models.length && totalAttempts < 2) {
    const model = models[modelIndex];
    const sessionId = `${sessionPrefix}-${randomUUID()}`;
    const args = buildTirionArgs({
      worktreeDir: worktreePath,
      sessionId,
      prompt,
      config: { ...config, model },
      resultFile,
      resumeExisting: false,
    });
    appendEvent(
      { type: "fix.model_tried", runId, issueKey, model },
      runsRoot,
    );
    // Launch tirion through its absolute path; bare names resolved through
    // PATH are rejected by static analysis (see src/bins.js). The command is
    // only resolved when the default spawner is used: injected test spawners
    // supply their own command and must not require a real tirion on disk.
    const command = tirionCommand ?? (usesDefaultSpawner ? resolveBinOnce("tirion") : "tirion");
    const tirionResult = await spawnTirion(command, args, {
      cwd: worktreePath,
      timeoutMs: config.timeoutSeconds * 1000 + 30000,
      store: path.join(
        path.dirname(resultFile),
        "omega-subagent-sessions.json"
      ),
    });
    const classification = classifyTirionResult(tirionResult);

    if (classification.kind === "transient") {
      consecutiveTransient += 1;
      appendEvent(
        {
          type: "fix.provider_error",
          runId,
          issueKey,
          model,
          reason: classification.reason,
          streak: consecutiveTransient,
        },
        runsRoot,
      );
      if (consecutiveTransient >= MAX_ATTEMPTS_PER_MODEL) {
        modelIndex += 1;
        attemptsOnModel = 0;
        consecutiveTransient = 0;
        if (modelIndex < models.length) {
          appendEvent(
            {
              type: "fix.model_switch",
              runId,
              issueKey,
              fromModel: model,
              toModel: models[modelIndex],
              reason: "provider_errors",
            },
            runsRoot,
          );
        }
        continue;
      }
      await sleepFn(backoffDelayMs(consecutiveTransient));
      continue;
    }

    // Usage errors, not-found failures and interruptions abort the run:
    // they never retry, never switch models, and never count as provider
    // errors or attempts.
    if (
      classification.kind === "usage_error" ||
      classification.kind === "not_found" ||
      classification.kind === "interrupted"
    ) {
      appendEvent(
        {
          type: "fix.failed",
          runId,
          issueKey,
          model,
          reason: classification.reason,
          stderrTail: stderrTail(tirionResult.stderr),
        },
        runsRoot,
      );
      updatePhase(runId, "rejected", runsRoot, { lastFailureReason: classification.reason });
      return {
        success: false,
        reason: classification.reason,
        interrupted: classification.kind === "interrupted",
      };
    }

    consecutiveTransient = 0;

    if (classification.kind === "failed_attempt") {
      totalAttempts += 1;
      // An attempt counts only when Tirion ran and produced a bad result.
      attemptsOnModel += 1;
      appendEvent(
        {
          type: "fix.attempted",
          runId,
          issueKey,
          attempt: totalAttempts,
          model,
          rule: issue.rule,
          filePath: issue.filePath,
          line: issue.line,
        },
        runsRoot,
      );
      appendEvent(
        {
          type: "fix.failed",
          runId,
          issueKey,
          attempt: attemptsOnModel,
          model,
          reason: classification.reason,
          stderrTail: stderrTail(tirionResult.stderr),
        },
        runsRoot,
      );
      if (attemptsOnModel >= MAX_ATTEMPTS_PER_MODEL) {
        modelIndex += 1;
        attemptsOnModel = 0;
        continue;
      }
      await sleepFn(backoffDelayMs(attemptsOnModel));
      continue;
    }
    totalAttempts += 1;

    appendEvent(
      {
        type: "fix.attempted",
        runId,
        issueKey,
        attempt: totalAttempts,
        model,
        rule: issue.rule,
        filePath: issue.filePath,
        line: issue.line,
      },
      runsRoot,
    );
    appendEvent({ type: "fix.result_received", runId, issueKey, model }, runsRoot);
    updatePhase(runId, "checking", runsRoot, { currentIssueKey: issueKey });
    const verification = await verifyCandidate({
      worktreePath,
      issue,
      checks: manifest.requiredChecks ?? ["npm test"],
      runners: checkRunners,
    });
    if (!verification.ok) {
      await discardWorktree(repoRoot, worktreePath, branch);
      appendEvent(
        {
          type: "fix.rejected",
          runId,
          issueKey,
          attempt: attemptsOnModel,
          model,
          reason: verification.reason,
        },
        runsRoot,
      );
      appendEvent(
        {
          type: "fix.failed",
          runId,
          issueKey,
          attempt: attemptsOnModel,
          model,
          reason: verification.reason,
        },
        runsRoot,
      );
      updatePhase(runId, "rejected", runsRoot, { lastFailureReason: verification.reason });
      return { success: false, reason: verification.reason };
    }

    const commitResult = await commitFix(worktreePath, issueKey);
    if (!commitResult.ok) {
      await discardWorktree(repoRoot, worktreePath, branch);
      appendEvent(
        { type: "fix.rejected", runId, issueKey, model, reason: commitResult.reason },
        runsRoot,
      );
      updatePhase(runId, "rejected", runsRoot, { lastFailureReason: commitResult.reason });
      return { success: false, reason: commitResult.reason };
    }

    // The commit lives on the branch; the worktree itself is no longer needed.
    await git(["-C", repoRoot, "worktree", "remove", worktreePath]);
    appendEvent(
      { type: "fix.retained", runId, issueKey, model, commit: commitResult.commit, branch },
      runsRoot,
    );
    updatePhase(runId, "retained", runsRoot, {
      currentIssueKey: issueKey,
      commit: commitResult.commit,
    });
    return { success: true, reason: "retained", commit: commitResult.commit };
  }

  const reason = "all models exhausted their attempt budget";
  appendEvent({ type: "fix.exhausted", runId, issueKey, reason }, runsRoot);
  updatePhase(runId, "rejected", runsRoot, { lastFailureReason: reason });
  return { success: false, reason };
}
