import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { processCycle } from "../src/scheduler.js";
import {
  createRun,
  readEvents,
} from "../src/ledger.js";

test("live Omega selector and Tirion fixer complete remediation", {
  skip: process.env.NS_LIVE_TEST !== "1",
  timeout: 1500000,
}, async () => {
  const repoRoot = mkdtempSync(
    path.join(tmpdir(), "night-shift-live-")
  );

  console.log("Evidence directory:", repoRoot);

  const git = (...args) =>
    execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim();

  writeFileSync(
    path.join(repoRoot, ".gitignore"),
    "runs/\nworktrees/\n"
  );

  writeFileSync(
    path.join(repoRoot, "target.js"),
    `export function label(value) {
  let result = "";
  switch (value) {
    case 1:
      result = "one";
    case 2:
      result = "two";
      break;
    default:
      result = "unknown";
  }
  return result;
}
`
  );

  writeFileSync(
    path.join(repoRoot, "package.json"),
    JSON.stringify({
      type: "module",
      scripts: { test: "node --test target.test.js" },
    })
  );

  writeFileSync(
    path.join(repoRoot, "target.test.js"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { label } from "./target.js";

test("labels remain correct", () => {
  assert.equal(label(1), "one");
  assert.equal(label(2), "two");
  assert.equal(label(3), "unknown");
});
`
  );

  git("init", "-q");
  git("config", "user.name", "Night Shift Test");
  git("config", "user.email", "test@example.com");
  git("add", ".");
  git("commit", "-qm", "Seed missing break");

  const baseCommit = git("rev-parse", "HEAD");
  const runId = "omega-live-" + Date.now();
  const runsRoot = path.join(repoRoot, "runs");

  createRun(runId, runsRoot);

  const issue = {
    key: "OMEGA-LIVE-1",
    rule: "javascript:S128",
    severity: "BLOCKER",
    type: "CODE_SMELL",
    component: "live:target.js",
    line: 4,
    impacts: [],
    message: "Add the missing break after case 1.",
  };

  const agentDir = path.join(repoRoot, ".omega", "agents");
  mkdirSync(agentDir, { recursive: true });

  copyFileSync(
    path.resolve(".omega/agents/sonar-selector.json"),
    path.join(agentDir, "sonar-selector.json")
  );

  await processCycle(
    runId,
    runsRoot,
    async () => [issue],
    "live-project",
    "main",
    undefined,
    {
      repoRoot,
      baseCommit,
      publish: false,
    }
  );

  const ledger = readEvents(runId, runsRoot);

  const review = ledger.findIndex(
    e => e.type === "selector.reviewed" &&
         e.decision === "APPROVE"
  );

  const handoff = ledger.findIndex(
    e => e.type === "handoff.written"
  );

  const retained = ledger.findIndex(
    e => e.type === "fix.retained"
  );

  assert.ok(review >= 0, "Selector must approve");
  assert.ok(handoff > review, "Handoff must follow review");
  assert.ok(retained > handoff, "Fix must follow handoff");

  const result = {
    success: true,
    commit: ledger[retained].commit,
  };

  assert.ok(result.commit);
  console.log("Selector:", ledger[review]);
  console.log("Fix outcome:", result);

  const sessionStore = path.join(
    runsRoot,
    runId,
    "omega-subagent-sessions.json"
  );

  assert.ok(existsSync(sessionStore));

  const events = readEvents(runId, runsRoot);

  assert.ok(events.some(
    e => e.type === "fix.retained"
  ));

  console.log("Omega session store:", sessionStore);
  console.log("Retained commit:", result.commit);
  console.log(git("show", "--stat", result.commit));
  console.log(git("show", `${result.commit}:target.js`));

  assert.equal(git("rev-parse", "HEAD"), baseCommit);
});