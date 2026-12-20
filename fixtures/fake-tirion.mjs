#!/usr/bin/env node
// Fake Tirion for fixer tests. Reads a JSON script from FAKE_TIRION_SCRIPT:
// [{ actions: [{ kind: "edit" | "provider-error" | "timeout", ... }] }].
// The first call consumes actions[0]; later calls advance through the list.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const stateFile = process.env.FAKE_TIRION_STATE;
const script = JSON.parse(readFileSync(process.env.FAKE_TIRION_SCRIPT, "utf8"));
let index = 0;
if (stateFile) {
  try {
    index = Number(readFileSync(stateFile, "utf8")) || 0;
  } catch {
    index = 0;
  }
}
if (stateFile) {
  writeFileSync(stateFile, String(index + 1));
}
const action = script[Math.min(index, script.length - 1)];

function argValue(flag) {
  const at = process.argv.indexOf(flag);
  return at === -1 ? null : process.argv[at + 1];
}

const resultFile = argValue("--result-file");
const prompt = argValue("--prompt") ?? "";

if (action.kind === "provider-error") {
  if (resultFile) {
    writeFileSync(resultFile, JSON.stringify({ error: action.message ?? "provider error" }));
  }
  process.stderr.write(action.message ?? "HTTP 503 service unavailable\n");
  process.exit(action.exitCode ?? 75);
}

if (action.kind === "timeout") {
  if (resultFile) {
    writeFileSync(resultFile, JSON.stringify({ error: "timed out" }));
  }
  process.exit(143);
}

if (action.kind === "edit") {
  const target = path.resolve(process.cwd(), action.file);
  writeFileSync(target, action.contents);
  if (resultFile) {
    writeFileSync(resultFile, JSON.stringify({ result: "done", file: action.file }));
  }
  process.exit(0);
}

// kind === "noop": exit 0 without touching anything.
if (resultFile) {
  writeFileSync(resultFile, JSON.stringify({ result: "noop" }));
}
process.exit(0);
