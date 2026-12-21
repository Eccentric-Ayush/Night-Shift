// SonarCloud PR-verification client for the publisher (Step 4b). These are
// the public API endpoints, so no token is needed or sent.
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

  // Quality gate status for the PR analysis. null means the analysis does
  // not exist yet (SonarQube answers 404), which the poller treats as
  // "keep waiting".
  async projectGateStatus(projectKey, prNumber) {
    const url = new URL("/api/qualitygates/project_status", SONAR_ROOT);
    url.searchParams.set("projectKey", projectKey);
    url.searchParams.set("pullRequest", String(prNumber));
    try {
      const data = await this.getJson(url.toString());
      return data?.projectStatus?.status ?? null;
    } catch (error) {
      if (String(error.message).includes("404")) return null;
      throw error;
    }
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

  // The PR's entry in the project's pull-request list, or null when the PR
  // is not listed yet. Public endpoint, no token.
  async prListEntry(projectKey, prNumber) {
    const url = new URL("/api/project_pull_requests/list", SONAR_ROOT);
    url.searchParams.set("project", projectKey);
    const data = await this.getJson(url.toString());
    const entries = Array.isArray(data?.pullRequests) ? data.pullRequests : [];
    return entries.find((pr) => Number(pr.pullRequest) === Number(prNumber)) ?? null;
  }

  // True only when the PR is listed and its analysis date is set. A missing
  // analysis date means no analysis has completed for the PR, which the
  // poller treats as "not ready yet". Fetch failures resolve to false for the
  // same reason: a transient error must never decide the outcome.
  async analysisCompleted(projectKey, prNumber) {
    let entry;
    try {
      entry = await this.prListEntry(projectKey, prNumber);
    } catch {
      return false;
    }
    return (
      entry !== null &&
      typeof entry.analysisDate === "string" &&
      entry.analysisDate.trim() !== ""
    );
  }
}

// Decides whether a retained fix may be accepted from one gate/issues
// snapshot. Pure so the polling loop stays thin and testable.
//   gateStatus: "OK" | "ERROR" | "WARN" | null (analysis not seen yet)
//   issues: open PR issues, each { key, ... }
//   targetIssueKey: the issue the fix is supposed to resolve
//   baselineIssueKeys: open issues seen on main before the PR was opened
export function evaluateAcceptance({ gateStatus, issues, targetIssueKey, baselineIssueKeys }) {
  if (gateStatus !== "OK") {
    return { accept: false, reason: `quality gate status is ${gateStatus ?? "not reported"}` };
  }
  const openKeys = new Set(issues.map((issue) => issue.key));
  if (openKeys.has(targetIssueKey)) {
    return { accept: false, reason: `issue ${targetIssueKey} is still open` };
  }
  const newKeys = issues.map((issue) => issue.key).filter((key) => !baselineIssueKeys.has(key));
  if (newKeys.length > 0) {
    return { accept: false, reason: `new open issues appeared: ${newKeys.join(", ")}` };
  }
  return { accept: true, reason: "quality gate OK, target issue closed, no new issues" };
}
