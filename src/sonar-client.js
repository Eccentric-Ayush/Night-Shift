import { readFileSync } from "node:fs";
import path from "node:path";

export const ALLOWED_RULES = Object.freeze([
  "javascript:S128",
  "javascript:S1219",
  "javascript:S3516",
]);

export const EXCLUDED_IMPACTS = Object.freeze(["Reliability", "Security"]);

export async function fetchSonarIssues(projectKey, branch = "main", token) {
  const url = new URL("https://sonarcloud.io/api/issues/search");
  url.searchParams.set("projectKeys", projectKey);
  url.searchParams.set("branch", branch);
  url.searchParams.set("statuses", "OPEN");
  url.searchParams.set("ps", "500");

  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(url, { headers });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`SonarQube API error ${response.status}: ${text}`);
  }
  const data = await response.json();
  return data.issues ?? [];
}

export function loadProjectKey(configPath = "sonar-project.properties") {
  const content = readFileSync(configPath, "utf8");
  const match = content.match(/^sonar\.projectKey\s*=\s*(.+)$/m);
  if (!match) throw new Error("sonar.projectKey not found in " + configPath);
  return match[1].trim();
}

export function isEligibleIssue(issue) {
  if (!ALLOWED_RULES.includes(issue.rule)) return false;
  const impacts = issue.impacts ?? [];
  for (const impact of impacts) {
    if (EXCLUDED_IMPACTS.includes(impact.softwareQuality)) return false;
  }
  return true;
}

export function rankIssues(issues) {
  return [...issues].sort((a, b) => {
    const fileA = a.component?.replace(/^[^:]+:/, "") ?? "";
    const fileB = b.component?.replace(/^[^:]+:/, "") ?? "";
    const cmp = fileA.localeCompare(fileB);
    if (cmp !== 0) return cmp;
    return (a.line ?? 0) - (b.line ?? 0);
  });
}