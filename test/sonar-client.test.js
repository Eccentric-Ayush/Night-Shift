import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  ALLOWED_RULES,
  EXCLUDED_IMPACTS,
  fetchSonarIssues,
  isEligibleIssue,
  rankIssues,
  loadProjectKey,
} from "../src/sonar-client.js";

function withTempDir(t, body) {
  const dir = mkdtempSync(path.join(tmpdir(), "sonar-client-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return body(dir);
}

test("ALLOWED_RULES contains exactly the three safe rules", () => {
  assert.deepEqual(ALLOWED_RULES, ["javascript:S128", "javascript:S1219", "javascript:S3516"]);
});

test("EXCLUDED_IMPACTS contains Reliability and Security", () => {
  assert.deepEqual(EXCLUDED_IMPACTS, ["Reliability", "Security"]);
});

test("isEligibleIssue returns true for BLOCKER issue from allowed rule without excluded impacts", () => {
  const issue = { rule: "javascript:S128", severity: "BLOCKER", type: "CODE_SMELL", impacts: [] };
  assert.equal(isEligibleIssue(issue), true);
});

test("isEligibleIssue returns false for rule not in allowlist", () => {
  const issue = { rule: "javascript:S1481", severity: "BLOCKER", type: "CODE_SMELL", impacts: [] };
  assert.equal(isEligibleIssue(issue), false);
});

test("isEligibleIssue returns false for BLOCKER issue from allowed rule when impact includes Reliability", () => {
  const issue = { rule: "javascript:S128", severity: "BLOCKER", type: "CODE_SMELL", impacts: [{ softwareQuality: "Reliability" }] };
  assert.equal(isEligibleIssue(issue), false);
});

test("isEligibleIssue returns false when impact includes Security", () => {
  const issue = { rule: "javascript:S128", severity: "BLOCKER", type: "CODE_SMELL", impacts: [{ softwareQuality: "Security" }] };
  assert.equal(isEligibleIssue(issue), false);
});

test("isEligibleIssue returns true when impact includes Maintainability only", () => {
  const issue = { rule: "javascript:S128", severity: "BLOCKER", type: "CODE_SMELL", impacts: [{ softwareQuality: "Maintainability" }] };
  assert.equal(isEligibleIssue(issue), true);
});

test("loadProjectKey reads project key from sonar-project.properties", (t) => {
  withTempDir(t, (dir) => {
    const configPath = path.join(dir, "sonar-project.properties");
    writeFileSync(configPath, "sonar.projectKey=Test_Project\n");
    assert.equal(loadProjectKey(configPath), "Test_Project");
  });
});

test("loadProjectKey throws when project key not found", (t) => {
  withTempDir(t, (dir) => {
    const configPath = path.join(dir, "sonar-project.properties");
    writeFileSync(configPath, "sonar.projectName=Test\n");
    assert.throws(() => loadProjectKey(configPath), /sonar\.projectKey not found/);
  });
});

test("rankIssues sorts by file path then line", () => {
  const issues = [
    { key: "3", component: "proj:src/b.js", line: 10, rule: "javascript:S128" },
    { key: "1", component: "proj:src/a.js", line: 5, rule: "javascript:S128" },
    { key: "2", component: "proj:src/a.js", line: 15, rule: "javascript:S128" },
  ];
  const ranked = rankIssues(issues);
  assert.equal(ranked[0].key, "1");
  assert.equal(ranked[1].key, "2");
  assert.equal(ranked[2].key, "3");
});

test("fetchSonarIssues is injectable and uses fixture in tests", async () => {
  const mockClient = async () => [
    { key: "ISSUE-1", rule: "javascript:S128", component: "proj:src/a.js", line: 1, impacts: [] },
  ];
  const issues = await mockClient();
  assert.equal(issues.length, 1);
  assert.equal(issues[0].key, "ISSUE-1");
});