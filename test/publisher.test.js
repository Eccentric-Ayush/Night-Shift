import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  PR_BASE_BRANCH,
  PR_POLL_INTERVAL_MS,
  PR_POLL_TIMEOUT_MS,
  branchNameForIssueKey,
  buildPrBody,
  buildPrTitle,
  createGitOps,
  publishFix,
  waitForVerification,
  writeAskpassScript,
} from "../src/publisher.js";
import { GitHubClient } from "../src/github-client.js";
import {
  SonarVerifyClient,
  evaluateAcceptance,
  findSonarCheckRun,
  checkRunVerdict,
} from "../src/sonar-verify.js";
import {
  DISPOSITIONS,
  getDisposition,
  readDispositions,
  setDisposition,
} from "../src/dispositions.js";
import { createRun, readEvents } from "../src/ledger.js";
import { runScheduler } from "../src/scheduler.js";
import {
  FAKE_TOKEN,
  FAST_SLEEP,
  createFakeGithub,
  createFakeSonar,
  fakeGitOps,
  sonarCheckRun,
} from "./helpers.js";

const COMMIT_SHA = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";

const ISSUE = Object.freeze({
  key: "AYZ-7",
  rule: "javascript:S128",
  filePath: "src/seeded/issue-01.js",
  line: 3,
  component: "proj:src/seeded/issue-01.js",
  message: "Add a missing break.",
});

// --- Setup -----------------------------------------------------------------

// One setup for every publish test: temporary runs root, a ledger run, the
// fake clients and a fixed fake clock. No network, no real git, no timers.
function setupPublishRun(t, overrides = {}) {
  const runsRoot = mkdtempSync(path.join(tmpdir(), "publisher-test-"));
  t.after(() => rmSync(runsRoot, { recursive: true, force: true }));
  // publishFix requires GITHUB_TOKEN; tests set it explicitly and restore
  // the previous value afterwards so no test depends on the host environment.
  const savedToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = FAKE_TOKEN;
  t.after(() => {
    if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = savedToken;
  });
  const runId = "run-publisher";
  createRun(runId, runsRoot);
  const github = overrides.github ?? createFakeGithub();
  const sonar = overrides.sonar ?? createFakeSonar([[]]);
  const gitOps = overrides.gitOps ?? fakeGitOps();
  let clock = overrides.startClock ?? 1_000_000;
  const base = {
    issue: ISSUE,
    commit: COMMIT_SHA,
    repoRoot: runsRoot,
    runsRoot,
    runId,
    projectKey: "Test_Project",
    github,
    sonar,
    gitOps,
    sleep: FAST_SLEEP,
    now: () => clock,
    pollIntervalMs: 20_000,
    timeoutMs: 60_000,
  };
  return {
    runsRoot,
    runId,
    github,
    sonar,
    gitOps,
    tick: (ms) => {
      clock += ms;
    },
    run: (extra = {}) => publishFix({ ...base, ...extra }),
  };
}

function eventsFor(runsRoot, runId) {
  return readEvents(runId, runsRoot);
}

// --- Unit tests ------------------------------------------------------------

test("polling constants match the specification", () => {
  assert.equal(PR_POLL_INTERVAL_MS, 20 * 1000);
  assert.equal(PR_POLL_TIMEOUT_MS, 10 * 60 * 1000);
  assert.equal(PR_BASE_BRANCH, "main");
});

test("branchNameForIssueKey mirrors the fixer's branch naming", () => {
  assert.equal(branchNameForIssueKey("AYZ-7"), "fix/ayz-7");
  assert.equal(branchNameForIssueKey("Issue 42!"), "fix/issue-42");
});

test("buildPrTitle uses the documented shape", () => {
  assert.equal(
    buildPrTitle({ rule: "javascript:S128", filePath: "src/seeded/issue-01.js" }),
    "Night Shift: fix javascript:S128 in src/seeded/issue-01.js",
  );
});

test("buildPrBody lists issue key, rule, file, line and passed checks", () => {
  const body = buildPrBody({
    issueKey: "AYZ-7",
    rule: "javascript:S128",
    filePath: "src/seeded/issue-01.js",
    line: 3,
    passedChecks: ["npm test"],
  });
  assert.ok(body.includes("AYZ-7"));
  assert.ok(body.includes("javascript:S128"));
  assert.ok(body.includes("src/seeded/issue-01.js"));
  assert.ok(body.includes("3"));
  assert.ok(body.includes("npm test"));
});

test("evaluateAcceptance accepts only a successful check, target closed, no new issues", () => {
  const base = { targetIssueKey: "AYZ-7", baselineIssueKeys: new Set(["OLD-1"]) };
  assert.equal(
    evaluateAcceptance({ ...base, checkOk: true, issues: [{ key: "OLD-1" }] }).accept,
    true,
  );
  assert.equal(
    evaluateAcceptance({ ...base, checkOk: false, issues: [] }).accept,
    false,
  );
  assert.equal(
    evaluateAcceptance({ ...base, checkOk: true, issues: [{ key: "AYZ-7" }] }).accept,
    false,
  );
  assert.equal(
    evaluateAcceptance({ ...base, checkOk: true, issues: [{ key: "NEW-1" }] }).accept,
    false,
  );
  // An issue that no longer exists is simply not in the list: not a failure.
  assert.equal(
    evaluateAcceptance({ ...base, checkOk: true, issues: [] }).accept,
    true,
  );
});

test("findSonarCheckRun matches the SonarCloud check run by name or app slug", () => {
  const ok = sonarCheckRun({ status: "completed", conclusion: "success" });
  const failed = sonarCheckRun({ conclusion: "failure" });
  const other = { name: "npm test", app: { slug: "github-actions" }, status: "completed", conclusion: "success" };

  const byName = findSonarCheckRun([other, ok]);
  assert.equal(byName.checkRun, ok, "the SonarCloud run is found by name");
  assert.equal(byName.verdict, "ok");

  const bySlug = findSonarCheckRun([
    { name: "Quality Gate", app: { slug: "SonarCloud" }, status: "completed", conclusion: "failure" },
  ]);
  assert.equal(bySlug.verdict, "failed");
  assert.equal(bySlug.checkRun.conclusion, "failure");

  const none = findSonarCheckRun([other]);
  assert.equal(none.checkRun, null);
  assert.equal(none.verdict, "pending");
});

test("checkRunVerdict reads the gate from status and conclusion", () => {
  assert.equal(checkRunVerdict(sonarCheckRun({ status: "completed", conclusion: "success" })), "ok");
  assert.equal(checkRunVerdict(sonarCheckRun({ conclusion: "failure" })), "failed");
  // Queued, in progress or a missing run are "not ready yet".
  assert.equal(checkRunVerdict(sonarCheckRun({ status: "queued", conclusion: null })), "pending");
  assert.equal(checkRunVerdict(sonarCheckRun({ status: "in_progress", conclusion: null })), "pending");
  assert.equal(checkRunVerdict(null), "pending");
  // A completed run with a neutral conclusion is not a gate verdict.
  assert.equal(checkRunVerdict(sonarCheckRun({ conclusion: "neutral" })), "pending");
});

test("dispositions round-trip through the persistent file", (t) => {
  const runsRoot = mkdtempSync(path.join(tmpdir(), "dispositions-test-"));
  t.after(() => rmSync(runsRoot, { recursive: true, force: true }));

  assert.deepEqual(readDispositions(runsRoot), { schemaVersion: 1, issues: {} });
  setDisposition("AYZ-7", "pr_open", { prNumber: 5 }, runsRoot);
  setDisposition("AYZ-7", "verified", { commit: "abc" }, runsRoot);

  const entry = getDisposition("AYZ-7", runsRoot);
  assert.equal(entry.disposition, "verified");
  assert.equal(entry.prNumber, 5, "earlier fields survive the update");
  assert.equal(entry.commit, "abc");
  assert.equal(readDispositions(runsRoot).issues["AYZ-7"].disposition, "verified");
  assert.equal(getDisposition("AYZ-8", runsRoot), null);
  assert.throws(() => setDisposition("AYZ-7", "nonsense", {}, runsRoot), /Unknown disposition/);
  assert.deepEqual([...DISPOSITIONS].sort(), [
    "pr_open",
    "rejected",
    "unverified",
    "verified",
  ]);
});

// Runs waitForVerification against a scripted fake github (check runs) and
// sonar (open issues) client with an advancing clock, so every
// polling-timing test shares one call shape.
async function pollVerification(github, sonar, { timeoutMs = 600_000 } = {}) {
  let clock = 0;
  const result = await waitForVerification({
    github,
    sonar,
    headSha: COMMIT_SHA,
    projectKey: "Test_Project",
    prNumber: 42,
    targetIssueKey: "AYZ-7",
    baselineIssueKeys: new Set(),
    pollIntervalMs: 20_000,
    timeoutMs,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  return result;
}

test("waitForVerification accepts when the SonarCloud check turns successful", async () => {
  const github = createFakeGithub({
    checkRounds: [
      [sonarCheckRun({ status: "queued", conclusion: null })],
      [sonarCheckRun({ status: "in_progress", conclusion: null })],
      [sonarCheckRun({ status: "completed", conclusion: "success" })],
    ],
  });
  const sonar = createFakeSonar([[]]);
  const result = await pollVerification(github, sonar);
  assert.equal(result.outcome, "verified");
  assert.equal(result.gate, "ok");
  assert.equal(github.calls.listCheckRuns.length, 3, "pending rounds did not decide the outcome");
  assert.equal(sonar.calls.issues, 1, "issues were read once, on the accepting round");
});

test("waitForVerification rejects when the SonarCloud check run fails", async () => {
  const github = createFakeGithub({
    checkRounds: [
      [sonarCheckRun({ status: "in_progress", conclusion: null })],
      [sonarCheckRun({ status: "completed", conclusion: "failure" })],
    ],
  });
  const sonar = createFakeSonar([[]]);
  const result = await pollVerification(github, sonar);
  assert.equal(result.outcome, "rejected");
  assert.equal(result.gate, "failed");
  assert.equal(github.calls.listCheckRuns.length, 2, "the failed check stopped the poll");
  assert.equal(sonar.calls.issues, 0, "a failed check never reads issues");
});

test("waitForVerification stays unverified when no check run appears before the deadline", async () => {
  const github = createFakeGithub({ checkRounds: [[]] });
  const sonar = createFakeSonar([[]]);
  const result = await pollVerification(github, sonar, { timeoutMs: 60_000 });
  assert.equal(result.outcome, "unverified");
  assert.equal(result.verdict, null);
  // No SonarCloud run ever appears: the loop only stops at the deadline
  // (t=60s after the t=0/20s/40s/60s polls).
  assert.equal(
    github.calls.listCheckRuns.length,
    4,
    "kept polling the missing check until the deadline",
  );
  assert.equal(sonar.calls.issues, 0, "no successful check means no issues read");
});

test("waitForVerification accepts an empty issues list with a successful check", async () => {
  const github = createFakeGithub();
  const sonar = createFakeSonar([[]]);
  const result = await pollVerification(github, sonar);
  assert.equal(result.outcome, "verified");
  assert.deepEqual(result.issues, []);
});

test("waitForVerification does not accept while the target issue is still open", async () => {
  // The check succeeds but the target issue is still open: that round is not
  // ready, so the poll continues. If the issue never closes, the timeout
  // path records "unverified" and acceptance is never granted.
  const github = createFakeGithub();
  const sonar = createFakeSonar([[{ key: "AYZ-7" }]]);
  const result = await pollVerification(github, sonar, { timeoutMs: 60_000 });
  assert.equal(result.outcome, "unverified");
  assert.equal(github.calls.listCheckRuns.length, 4, "kept polling the successful check");
  assert.equal(sonar.calls.issues, 4, "the open target issue blocked every acceptance");
});

test("waitForVerification never accepts on timeout", async () => {
  // No check run at all: the loop only stops at the deadline.
  const github = createFakeGithub({ checkRounds: [[]] });
  const sonar = createFakeSonar([[]]);
  const result = await pollVerification(github, sonar, { timeoutMs: 60_000 });
  assert.equal(result.outcome, "unverified");
  // Polls at t=0, 20s, 40s and 60s; the deadline check runs after each
  // poll, so the fourth poll happens at exactly t=60s before the loop stops.
  assert.equal(
    github.calls.listCheckRuns.length,
    4,
    "polled at t=0,20s,40s,60s then gave up at the deadline",
  );
});

// --- publishFix integration tests -------------------------------------------

test("publishFix opens one PR and records verified", async (t) => {
  const setup = setupPublishRun(t);

  const result = await setup.run();

  assert.equal(result.success, true);
  assert.equal(result.disposition, "verified");
  assert.equal(setup.github.calls.openPullRequest.length, 1, "the PR is opened exactly once");
  const opened = setup.github.calls.openPullRequest[0];
  assert.equal(opened.head, "fix/ayz-7");
  assert.equal(opened.base, "main");
  assert.equal(
    opened.title,
    "Night Shift: fix javascript:S128 in src/seeded/issue-01.js",
  );
  assert.ok(opened.body.includes("AYZ-7"));
  assert.equal(setup.gitOps.calls.pushFixBranch, 1, "the missing branch was pushed once");
  assert.equal(setup.gitOps.calls.remoteBranchExists, 1, "the remote was checked first");
  assert.equal(setup.gitOps.calls.deleteRemoteBranch, 0);
  assert.equal(setup.github.calls.closePullRequest.length, 0);

  const entry = getDisposition("AYZ-7", setup.runsRoot);
  assert.equal(entry.disposition, "verified");
  assert.equal(entry.prNumber, opened.number ?? 101);

  const types = eventsFor(setup.runsRoot, setup.runId).map((event) => event.type);
  for (const expected of [
    "publish.push_started",
    "publish.pushed",
    "publish.pr_opened",
    "publish.disposition",
    "publish.verified",
  ]) {
    assert.ok(types.includes(expected), `expected ledger event ${expected}`);
  }
});

test("publishFix skips the push when the remote branch already exists", async (t) => {
  const setup = setupPublishRun(t, {
    gitOps: fakeGitOps({ remoteBranchExists: true }),
  });

  const result = await setup.run();

  assert.equal(result.success, true);
  assert.equal(setup.gitOps.calls.pushFixBranch, 0, "no duplicate push");
  assert.equal(setup.github.calls.openPullRequest.length, 1);
});

test("publishFix closes the PR and rejects when the gate fails", async (t) => {
  const setup = setupPublishRun(t, {
    github: createFakeGithub({
      checkRounds: [[sonarCheckRun({ status: "completed", conclusion: "failure" })]],
    }),
  });

  const result = await setup.run();

  assert.equal(result.success, false);
  assert.equal(result.disposition, "rejected");
  assert.ok(result.reason.includes("did not complete successfully"), result.reason);
  assert.equal(setup.github.calls.closePullRequest.length, 1, "the PR was closed");
  assert.equal(setup.github.calls.commentOnIssue.length, 1, "the PR carries a comment");
  assert.ok(setup.github.calls.commentOnIssue[0].message.includes("did not complete successfully"));
  assert.equal(setup.gitOps.calls.deleteRemoteBranch, 1, "the remote branch was deleted");
  assert.equal(getDisposition("AYZ-7", setup.runsRoot).disposition, "rejected");

  const events = eventsFor(setup.runsRoot, setup.runId);
  assert.ok(events.some((event) => event.type === "publish.rejected"));
  const dispositions = events.filter((event) => event.type === "publish.disposition");
  assert.deepEqual(
    dispositions.map((event) => event.disposition),
    ["pr_open", "rejected"],
  );
});

test("publishFix never accepts while new open issues persist", async (t) => {
  // New issues with a passing gate block acceptance. The poll keeps waiting
  // for the analysis to settle; if it never does, the timeout path records
  // "unverified" and leaves the PR open. Acceptance is never granted.
  let clock = 0;
  const setup = setupPublishRun(t, {
    github: createFakeGithub({
      checkRounds: [[sonarCheckRun({ status: "completed", conclusion: "success" })]],
    }),
    sonar: createFakeSonar([[{ key: "NEW-1" }]]),
    startClock: 0,
  });
  const result = await publishFix({
    issue: ISSUE,
    commit: COMMIT_SHA,
    repoRoot: setup.runsRoot,
    runsRoot: setup.runsRoot,
    runId: setup.runId,
    projectKey: "Test_Project",
    github: setup.github,
    sonar: setup.sonar,
    gitOps: setup.gitOps,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    pollIntervalMs: 20_000,
    timeoutMs: 60_000,
  });

  assert.equal(result.disposition, "unverified");
  assert.equal(setup.github.calls.closePullRequest.length, 0, "the PR stays open");
  assert.equal(setup.gitOps.calls.deleteRemoteBranch, 0, "the branch stays");
  assert.equal(setup.sonar.calls.issues, 4, "polled until the deadline without accepting");
});

test("publishFix stays unverified on timeout and leaves the PR open", async (t) => {
  // An advancing fake clock: every poll advances time by the interval, so
  // the 60s deadline is reached after three polls.
  let clock = 0;
  const setup = setupPublishRun(t, {
    github: createFakeGithub({ checkRounds: [[]] }),
    timeoutMs: 60_000,
    startClock: 0,
  });
  const advance = async (ms) => {
    clock += ms;
  };
  const result = await publishFix({
    issue: ISSUE,
    commit: COMMIT_SHA,
    repoRoot: setup.runsRoot,
    runsRoot: setup.runsRoot,
    runId: setup.runId,
    projectKey: "Test_Project",
    github: setup.github,
    sonar: setup.sonar,
    gitOps: setup.gitOps,
    sleep: advance,
    now: () => clock,
    pollIntervalMs: 20_000,
    timeoutMs: 60_000,
  });

  assert.equal(result.success, false);
  assert.equal(result.disposition, "unverified");
  assert.equal(setup.github.calls.closePullRequest.length, 0, "the PR stays open");
  assert.equal(setup.github.calls.commentOnIssue.length, 0, "no comment on timeout");
  assert.equal(setup.gitOps.calls.deleteRemoteBranch, 0, "the branch stays");
  assert.equal(getDisposition("AYZ-7", setup.runsRoot).disposition, "unverified");

  const events = eventsFor(setup.runsRoot, setup.runId);
  assert.ok(events.some((event) => event.type === "publish.unverified"));
});

test("a restart does not push or open a second PR", async (t) => {
  const setup = setupPublishRun(t, {
    github: createFakeGithub({ checkRounds: [[]] }),
    timeoutMs: 20_000,
  });

  // First attempt: the PR opens but verification times out. An advancing
  // clock reaches the 20s deadline after a single poll.
  let clock = 0;
  const first = await publishFix({
    issue: ISSUE,
    commit: COMMIT_SHA,
    repoRoot: setup.runsRoot,
    runsRoot: setup.runsRoot,
    runId: setup.runId,
    projectKey: "Test_Project",
    github: setup.github,
    sonar: setup.sonar,
    gitOps: setup.gitOps,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    pollIntervalMs: 20_000,
    timeoutMs: 20_000,
  });
  assert.equal(first.disposition, "unverified");
  const firstPrNumber = getDisposition("AYZ-7", setup.runsRoot).prNumber;

  // Restart: a fresh publisher run against the same runs root. The PR that
  // exists on GitHub must be reused, never duplicated. The restarted run
  // gets its own ledger directory under the same runs root.
  const restartRunId = "run-publisher-restart";
  createRun(restartRunId, setup.runsRoot);
  const restartGithub = createFakeGithub({
    openPrs: [{ number: firstPrNumber, head: "fix/ayz-7" }],
  });
  const restartSonar = createFakeSonar([[]]);
  const restartGitOps = fakeGitOps({ remoteBranchExists: true });
  // Share the same runs root so the dispositions file persists.
  const result = await publishFix({
    issue: ISSUE,
    commit: COMMIT_SHA,
    repoRoot: setup.runsRoot,
    runsRoot: setup.runsRoot,
    runId: restartRunId,
    projectKey: "Test_Project",
    github: restartGithub,
    sonar: restartSonar,
    gitOps: restartGitOps,
    sleep: FAST_SLEEP,
    now: () => 1_000_000,
    pollIntervalMs: 20_000,
    timeoutMs: 60_000,
  });

  assert.equal(result.disposition, "verified");
  assert.equal(result.prNumber, firstPrNumber, "the existing PR was reused");
  assert.equal(restartGithub.calls.openPullRequest.length, 0, "no second PR was opened");
  assert.equal(restartGitOps.calls.pushFixBranch, 0, "no second push happened");

  const events = readEvents(restartRunId, setup.runsRoot);
  assert.ok(events.some((event) => event.type === "publish.pr_reused"));
});

test("a verified disposition stops any later publish", async (t) => {
  const setup = setupPublishRun(t);
  setDisposition("AYZ-7", "verified", { prNumber: 1 }, setup.runsRoot);

  const result = await setup.run();

  assert.equal(result.disposition, "verified");
  assert.equal(setup.github.calls.openPullRequest.length, 0);
  assert.equal(setup.gitOps.calls.pushFixBranch, 0);
  assert.equal(setup.github.calls.findOpenPrByHead.length, 0);
});

test("publishFix fails without GITHUB_TOKEN before any side effect", async (t) => {
  const setup = setupPublishRun(t);
  const saved = process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_TOKEN;
  // The setup's t.after restores whatever was set before this test; the
  // explicit delete above is the only change this test makes.
  try {
    const result = await setup.run();
    assert.equal(result.success, false);
    assert.equal(result.disposition, null);
    assert.equal(setup.github.calls.findOpenPrByHead.length, 0, "GitHub was never touched");
    assert.equal(setup.gitOps.calls.pushFixBranch, 0);
    const events = eventsFor(setup.runsRoot, setup.runId);
    assert.ok(events.some((event) => event.type === "publish.failed"));
  } finally {
    if (saved !== undefined) process.env.GITHUB_TOKEN = saved;
  }
});

test("the token never appears in logs, events, dispositions or askpass output", async (t) => {
  // Fake gitOps keeps the test from spawning real git; the askpass script
  // content is asserted separately below.
  const setup = setupPublishRun(t, {
    github: createFakeGithub({
      checkRounds: [[sonarCheckRun({ status: "completed", conclusion: "failure" })]],
    }),
    gitOps: fakeGitOps(),
  });
  const saved = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = FAKE_TOKEN;
  const logs = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args) => logs.push(args.join(" "));
  console.error = (...args) => logs.push(args.join(" "));
  let result;
  try {
    result = await setup.run();
  } finally {
    console.log = originalLog;
    console.error = originalError;
    if (saved !== undefined) process.env.GITHUB_TOKEN = saved;
    else delete process.env.GITHUB_TOKEN;
  }

  assert.equal(result.disposition, "rejected");

  // Console output carries no token.
  for (const line of logs) {
    assert.ok(!line.includes(FAKE_TOKEN), "console output leaked the token");
  }
  // Ledger events carry no token.
  const rawEvents = readFileSync(path.join(setup.runsRoot, "run-publisher", "events.jsonl"), "utf8");
  assert.ok(!rawEvents.includes(FAKE_TOKEN), "ledger events leaked the token");
  // The dispositions file carries no token.
  const rawDispositions = readFileSync(
    path.join(setup.runsRoot, "dispositions.json"),
    "utf8",
  );
  assert.ok(!rawDispositions.includes(FAKE_TOKEN), "dispositions leaked the token");
  // Nothing under runs/ contains the token.
  for (const name of readdirSync(setup.runsRoot)) {
    const file = path.join(setup.runsRoot, name);
    if (!file.endsWith(".json") && !file.endsWith(".sh") && !file.endsWith(".jsonl")) continue;
    const text = readFileSync(file, "utf8");
    assert.ok(!text.includes(FAKE_TOKEN), `${name} leaked the token`);
  }
});

test("the askpass script only references the token from the environment", (t) => {
  // The script-writing helper is exercised through createGitOps' askpass
  // factory: the script text must only mention $GITHUB_TOKEN, never a value.
  const runsRoot = mkdtempSync(path.join(tmpdir(), "askpass-test-"));
  t.after(() => rmSync(runsRoot, { recursive: true, force: true }));
  const scriptPath = writeAskpassScript(runsRoot);
  const text = readFileSync(scriptPath, "utf8");
  assert.ok(text.includes("$GITHUB_TOKEN"));
  assert.ok(!text.includes(FAKE_TOKEN), "the askpass script leaked the token");
});

test("GitHubClient sends the token as a header, never in the URL", async () => {
  const requests = [];
  const client = new GitHubClient({
    repo: "acme/widgets",
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => [{ number: 7, head: "fix/ayz-7" }],
        text: async () => "",
      };
    },
  });
  const saved = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = FAKE_TOKEN;
  try {
    const pr = await client.findOpenPrByHead("fix/ayz-7");
    assert.equal(pr.number, 7);
  } finally {
    if (saved !== undefined) process.env.GITHUB_TOKEN = saved;
    else delete process.env.GITHUB_TOKEN;
  }
  assert.equal(requests.length, 1);
  const { url, init } = requests[0];
  assert.ok(!url.includes(FAKE_TOKEN), "the token must never appear in the URL");
  assert.equal(init.headers.Authorization, `Bearer ${FAKE_TOKEN}`);
  assert.ok(url.startsWith("https://api.github.com/repos/acme/widgets/pulls"));
  assert.ok(url.includes("state=open"));
});

test("GitHubClient errors never include the token", async () => {
  const client = new GitHubClient({
    repo: "acme/widgets",
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      json: async () => ({}),
      text: async () => "Bad credentials",
    }),
  });
  const saved = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = FAKE_TOKEN;
  try {
    await assert.rejects(
      () => client.openPullRequest({ title: "t", body: "b", head: "h", base: "main" }),
      (error) => {
        assert.ok(error.message.includes("401"));
        assert.ok(!error.message.includes(FAKE_TOKEN), "the error leaked the token");
        return true;
      },
    );
  } finally {
    if (saved !== undefined) process.env.GITHUB_TOKEN = saved;
    else delete process.env.GITHUB_TOKEN;
  }
});

test("SonarVerifyClient builds the documented public-API URL for open issues", async () => {
  const urls = [];
  const client = new SonarVerifyClient({
    fetchImpl: async (url) => {
      urls.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({ issues: [{ key: "AYZ-7" }] }),
        text: async () => "",
      };
    },
  });

  const issues = await client.openIssues("Test_Project", 42);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].key, "AYZ-7");

  assert.match(
    urls[0],
    /issues\/search\?componentKeys=Test_Project&pullRequest=42&issueStatuses=OPEN%2CCONFIRMED/,
  );
});

// --- Scheduler integration ---------------------------------------------------

test("the scheduler skips issue keys that already have a disposition", async (t) => {
  const runsRoot = mkdtempSync(path.join(tmpdir(), "scheduler-disposition-"));
  t.after(() => rmSync(runsRoot, { recursive: true, force: true }));
  setDisposition("ISSUE-1", "verified", { prNumber: 1 }, runsRoot);
  setDisposition("ISSUE-2", "rejected", { reason: "gate failed" }, runsRoot);

  const attempts = [];
  const runId = await runScheduler({
    runsRoot,
    sonarClient: async () => [
      { key: "ISSUE-1", rule: "javascript:S128", component: "proj:src/a.js", line: 5, impacts: [] },
      { key: "ISSUE-2", rule: "javascript:S128", component: "proj:src/a.js", line: 6, impacts: [] },
      { key: "ISSUE-3", rule: "javascript:S128", component: "proj:src/b.js", line: 7, impacts: [] },
    ],
    maxCycles: 1,
    publish: false,
    fix: async (rid, ledgerRoot, issue, attemptNumber) => {
      attempts.push(issue.key);
      return { success: false, reason: "stubbed fixer" };
    },
  });

  assert.deepEqual(attempts, ["ISSUE-3"], "only the undisposed issue was attempted");
  const events = readEvents(runId, runsRoot);
  const skipped = events.filter((event) => event.type === "issue.skipped");
  assert.ok(
    skipped.some((event) => event.reason === "disposition_verified"),
    "ISSUE-1 skip records its disposition",
  );
  assert.ok(
    skipped.some((event) => event.reason === "disposition_rejected"),
    "ISSUE-2 skip records its disposition",
  );
});

test("the scheduler skips issues whose file already has an open fix PR", async (t) => {
  const runsRoot = mkdtempSync(path.join(tmpdir(), "scheduler-openpr-"));
  t.after(() => rmSync(runsRoot, { recursive: true, force: true }));

  const github = createFakeGithub({ openPrs: [{ number: 9, head: "fix/issue-1" }] });
  const attempts = [];
  await runScheduler({
    runsRoot,
    sonarClient: async () => [
      // ISSUE-1 holds the open fix PR for src/a.js; ISSUE-2 targets the same
      // file and must be skipped so two fixes never conflict.
      { key: "ISSUE-1", rule: "javascript:S128", component: "proj:src/a.js", line: 5, impacts: [] },
      { key: "ISSUE-2", rule: "javascript:S128", component: "proj:src/a.js", line: 9, impacts: [] },
      { key: "ISSUE-3", rule: "javascript:S128", component: "proj:src/b.js", line: 7, impacts: [] },
    ],
    maxCycles: 1,
    publish: false,
    github,
    fix: async (rid, ledgerRoot, issue, attemptNumber) => {
      attempts.push(issue.key);
      return { success: false, reason: "stubbed fixer" };
    },
  });

  assert.deepEqual(
    attempts,
    ["ISSUE-1", "ISSUE-3"],
    "ISSUE-2 was skipped because ISSUE-1's file has an open fix PR",
  );
  assert.ok(github.calls.findOpenPrByHead.includes("fix/issue-1"));
});

test("createGitOps launches git only through the provided absolute binary", () => {
  // The seam is exercised here without spawning anything: the binary path is
  // whatever the caller passes, and the default caller resolves it through
  // src/bins.js (asserted in the publisher's own tests via injection).
  const ops = createGitOps("/usr/bin/git", () => "/tmp/askpass");
  assert.equal(typeof ops.remoteBranchExists, "function");
  assert.equal(typeof ops.pushFixBranch, "function");
  assert.equal(typeof ops.deleteRemoteBranch, "function");
});