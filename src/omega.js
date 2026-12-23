import path from "node:path";
import { resolveBinOnce, runCapture } from "./bins.js";

export function unwrapOmegaResult(response) {
  if (response.timedOut) {
    return {
      exitCode: 143,
      stdout: "",
      stderr: "Omega supervisor timed out",
      timedOut: true,
    };
  }

  let data;

  try {
    data = JSON.parse(response.stdout);
  } catch {
    throw new Error("Invalid Omega JSON response");
  }

  const result = data.result;

  if (!result) {
    throw new Error("Omega did not return a subagent result");
  }

  const exitCode = result.timedOut
    ? 143
    : result.cancelled
      ? 130
      : result.exitCode;

  if (!Number.isInteger(exitCode)) {
    throw new Error("Omega returned an invalid exit code");
  }

  if (exitCode === 0 && data.status !== "succeeded") {
    throw new Error("Omega supervisor did not report success");
  }

  return {
    exitCode,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    timedOut: result.timedOut === true,
  };
}

export async function spawnViaOmega(
  command,
  args,
  options = {}
) {
  const {
    cwd = process.cwd(),
    timeoutMs = 630000,
    store,
  } = options;

  if (!store) {
    throw new Error("Omega session store is required");
  }

  const promptIndex = args.indexOf("--prompt");

  if (promptIndex === -1 || !args[promptIndex + 1]) {
    throw new Error("Tirion prompt is missing");
  }

  const task = args[promptIndex + 1];
  const childArgs = [...args];

  childArgs[promptIndex + 1] = "-";

  const omegaArgs = [
    "subagent",
    "run",
    "--command",
    command,
    ...childArgs.map((arg) => `--arg=${arg}`),
    "--task",
    task,
    "--cwd",
    cwd,
    "--timeout-ms",
    String(timeoutMs),
    "--store",
    path.resolve(store),
    "--json",
  ];

  const response = await runCapture(
    resolveBinOnce("omega"),
    omegaArgs,
    {
      cwd,
      timeoutMs: timeoutMs + 30000,
    }
  );

  return unwrapOmegaResult(response);
}