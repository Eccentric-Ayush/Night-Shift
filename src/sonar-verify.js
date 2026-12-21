// SonarCloud PR-verification client for the publisher (Step 4b). These are
// the public API endpoints, so no token is needed or sent. The gate verdict
// comes from GitHub check runs (see src/publisher.js): project_status answers
// NONE for pull requests even after a passing analysis, so this client only
// reports the open issues of the PR analysis.
const SONAR_ROOT = "https://sonarcloud.io";

export class SonarVerifyClient {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async getJson(url) {
    const response = await this.fetchImpl(url, { headers: { Accept: "application/json" } });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`SonarQube API error ${response.status} for ${url}: ${text}`);
    }
    return response.json();
  }

  // Open/confirmed issues reported for the PR analysis.
  async openIssues(projectKey, prNumber) {
    const url = new URL("/api/issues/search", SONAR_ROOT);
    url.searchParams.set("componentKeys", projectKey);
    url.searchParams.set("pullRequest", String(prNumber));
    url.searchParams.set("issueStatuses", "OPEN,CONFIRMED");
    const data = await this.getJson(url.toString());
    return data?.issues ?? [];
  }
}

// Finds the check run that reports the SonarCloud gate. The match is a
// case-insensitive "includes" on the check-run name or its app slug (never a
// regex): the newest matching run wins. Returns { checkRun, verdict } where
// verdict is "ok" for status "completed" + conclusion "success", "failed" for
// "completed" + "failure", and "pending" for anything else (queued, in
// progress, missing) — a pending verdict keeps the poll going.
export function findSonarCheckRun(checkRuns) {
  const runs = Array.isArray(checkRuns) ? checkRuns : [];
  const matches = runs.filter((run) => {
    const name = typeof run?.name === "string" ? run.name.toLowerCase() : "";
    const app =
      typeof run?.app?.slug === "string" ? run.app.slug.toLowerCase() : "";
    return name.includes("sonarcloud") || app.includes("sonarcloud");
  });
  const checkRun = matches[0] ?? null;
  return { checkRun, verdict: checkRunVerdict(checkRun) };
}

// The gate verdict of one check run. Pure: "ok" / "failed" / "pending".
export function checkRunVerdict(checkRun) {
  if (!checkRun || checkRun.status !== "completed") return "pending";
  if (checkRun.conclusion === "success") return "ok";
  if (checkRun.conclusion === "failure") return "failed";
  return "pending";
}

// Decides whether a retained fix may be accepted from one issues snapshot.
// Pure so the polling loop stays thin and testable. The gate verdict
// (GitHub check run) is decided separately; acceptance needs the check to
// have succeeded, the target issue to be gone, and no new open issues.
//   checkOk: true only when the SonarCloud check run completed successfully
//   issues: open PR issues, each { key, ... }
//   targetIssueKey: the issue the fix is supposed to resolve
//   baselineIssueKeys: open issues seen on main before the PR was opened
export function evaluateAcceptance({ checkOk, issues, targetIssueKey, baselineIssueKeys }) {
  if (!checkOk) {
    return { accept: false, reason: "the SonarCloud check did not complete successfully" };
  }
  const openKeys = new Set(issues.map((issue) => issue.key));
  if (openKeys.has(targetIssueKey)) {
    return { accept: false, reason: `issue ${targetIssueKey} is still open` };
  }
  const newKeys = issues.map((issue) => issue.key).filter((key) => !baselineIssueKeys.has(key));
  if (newKeys.length > 0) {
    return { accept: false, reason: `new open issues appeared: ${newKeys.join(", ")}` };
  }
  return { accept: true, reason: "SonarCloud check succeeded, target issue closed, no new issues" };
}
