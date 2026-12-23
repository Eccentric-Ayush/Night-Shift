import path from "node:path";
import { resolveBinOnce, runCapture } from "./bins.js";

export function parseSelectorResult(response) {
  if (response.timedOut) {
    throw new Error("Omega selector timed out");
  }

  if (response.exitCode !== 0) {
    throw new Error("Omega selector execution failed");
  }

  const events = response.stdout
    .split("\n")
    .filter(line => line.trim())
    .map(line => JSON.parse(line));

  const started = events.find(
    e => e.type === "run.started"
  );

  const finished = events.filter(
    e => e.type === "run.finished"
  );

  if (
    !started?.run_id ||
    finished.length !== 1 ||
    finished[0].status !== "completed"
  ) {
    throw new Error("Omega selector did not complete");
  }

  const decision = finished[0].output?.trim();

  if (!["APPROVE", "REJECT"].includes(decision)) {
    throw new Error("Invalid Omega selector decision");
  }

  return {
    approved: decision === "APPROVE",
    decision,
    omegaRunId: started.run_id,
  };
}

export async function reviewCandidate(
  issue,
  options = {}
) {
  const repoRoot = options.repoRoot ?? process.cwd();

  const candidate = {
    key: issue.key,
    rule: issue.rule,
    severity: issue.severity,
    type: issue.type,
    filePath: issue.filePath ?? issue.component,
    line: issue.line,
    message: issue.message,
    impacts: issue.impacts,
  };

  const response = await runCapture(
    resolveBinOnce("omega"),
    [
      "run",
      "--spec",
      path.join(
        repoRoot,
        ".omega/agents/sonar-selector.json"
      ),
      "--backend",
      process.env.NS_SELECTOR_BACKEND || "nvidia",
      "--model",
      process.env.NS_SELECTOR_MODEL || "qwen/qwen4-35b-a3b",
      "--no-mcp",
      "--input",
      JSON.stringify(candidate),
      "--events",
    ],
    {
      cwd: repoRoot,
      timeoutMs: 300000,
    }
  );

  return parseSelectorResult(response);
}