// GitHub REST client for the publisher (Step 4b). The token is read from
// the GITHUB_TOKEN environment variable only at call time: it is never
// logged, never placed in a command line or URL, and never written to disk.
// It travels in an Authorization request header and nowhere else.
const GITHUB_API_ROOT = "https://api.github.com";

export class GitHubClient {
  constructor(options = {}) {
    this.repo = options.repo ?? defaultRepoSlug();
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  headers() {
    const token = process.env.GITHUB_TOKEN;
    if (typeof token !== "string" || token.trim() === "") {
      throw new Error("GITHUB_TOKEN environment variable is not set");
    }
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }

  async request(method, apiPath, body) {
    const url = `${GITHUB_API_ROOT}${apiPath}`;
    const init = { method, headers: this.headers() };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers["Content-Type"] = "application/json";
    }
    const response = await this.fetchImpl(url, init);
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      // The error message never contains the token: the token is only ever
      // in the request headers, and the API does not echo them.
      throw new Error(`GitHub API error ${response.status} for ${method} ${apiPath}: ${text}`);
    }
    if (response.status === 204) return null;
    return response.json();
  }

  // An open PR whose head is this repo's branch. The head qualifier uses the
  // "owner:branch" form the GitHub API expects; branch names are slugs made
  // safe by the fixer, so no URL encoding is needed.
  async findOpenPrByHead(branch) {
    const path = `/repos/${this.repo}/pulls?state=open&head=${defaultOwner()}:${branch}`;
    const pulls = await this.request("GET", path);
    return Array.isArray(pulls) && pulls.length > 0 ? pulls[0] : null;
  }

  async openPullRequest({ title, body, head, base }) {
    return this.request("POST", `/repos/${this.repo}/pulls`, { title, body, head, base });
  }

  async commentOnIssue(prNumber, message) {
    return this.request("POST", `/repos/${this.repo}/issues/${prNumber}/comments`, {
      body: message,
    });
  }

  async closePullRequest(prNumber) {
    return this.request("PATCH", `/repos/${this.repo}/pulls/${prNumber}`, { state: "closed" });
  }

  // The check runs for one commit, newest first as the API returns them. The
  // token rides in the request headers only, never in the URL.
  async listCheckRuns(sha) {
    const path = `/repos/${this.repo}/commits/${sha}/check-runs`;
    const data = await this.request("GET", path);
    return Array.isArray(data?.check_runs) ? data.check_runs : [];
  }
}

function defaultRepoSlug() {
  const fromEnv = process.env.NS_GITHUB_REPO;
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv.trim();
  return "Eccentric-Ayush/Night-Shift";
}

function defaultOwner() {
  const slug = defaultRepoSlug();
  const owner = slug.split("/")[0];
  return owner ?? "";
}
