import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  LEDGER_SCHEMA_VERSION,
  appendEvent,
  createRun,
  readEvents,
  readHandoff,
  readState,
  updatePhase,
  writeHandoff,
  writeStateAtomically,
} from "../src/ledger.js";

function withTempRuns(t, body) {
  const runsRoot = mkdtempSync(path.join(tmpdir(), "ledger-test-"));
  t.after(() => rmSync(runsRoot, { recursive: true, force: true }));
  return body(runsRoot);
}

test("createRun writes state.json and a creation event", (t) => {
  withTempRuns(t, (runsRoot) => {
    const state = createRun("run-001", runsRoot);
    assert.equal(state.schemaVersion, LEDGER_SCHEMA_VERSION);
    assert.equal(state.runId, "run-001");
    assert.equal(state.phase, "created");
    assert.equal(state.attempts, 0);

    const persisted = readState("run-001", runsRoot);
    assert.deepEqual(persisted, state);

    const events = readEvents("run-001", runsRoot);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "run.created");
    assert.equal(events[0].runId, "run-001");
    assert.ok(events[0].timestamp);
  });
});

test("updatePhase transitions persist and are logged", (t) => {
  withTempRuns(t, (runsRoot) => {
    createRun("run-002", runsRoot);
    const next = updatePhase("run-002", "selected", runsRoot, { selectedIssueKey: "AYz123" });
    assert.equal(next.phase, "selected");
    assert.equal(next.selectedIssueKey, "AYz123");

    const persisted = readState("run-002", runsRoot);
    assert.equal(persisted.phase, "selected");

    const events = readEvents("run-002", runsRoot);
    assert.deepEqual(
      events.map((event) => event.type),
      ["run.created", "phase.changed"],
    );
    assert.equal(events[1].from, "created");
    assert.equal(events[1].to, "selected");
  });
});

test("updatePhase rejects unknown phases", (t) => {
  withTempRuns(t, (runsRoot) => {
    createRun("run-003", runsRoot);
    assert.throws(() => updatePhase("run-003", "teleported", runsRoot), /Unknown phase/);
  });
});

test("handoff manifest round-trips atomically", (t) => {
  withTempRuns(t, (runsRoot) => {
    createRun("run-004", runsRoot);
    const manifest = {
      schemaVersion: LEDGER_SCHEMA_VERSION,
      runId: "run-004",
      phase: "selected",
      issue: {
        key: "AYz456",
        rule: "javascript:S1481",
        severity: "LOW",
        type: "CODE_SMELL",
        filePath: "src/seeded/issue-01.js",
        line: 2,
        message: "Remove this unused local variable.",
      },
      baseCommit: "abc123",
      attempts: 1,
      requiredChecks: ["npm test"],
      createdAt: new Date().toISOString(),
    };
    writeHandoff(manifest, runsRoot);

    const loaded = readHandoff("run-004", runsRoot);
    assert.deepEqual(loaded, manifest);

    const events = readEvents("run-004", runsRoot);
    assert.equal(events.at(-1).type, "handoff.written");
    assert.equal(events.at(-1).issueKey, "AYz456");
  });
});

test("handoff requires schemaVersion and a valid run id", (t) => {
  withTempRuns(t, (runsRoot) => {
    assert.throws(
      () => writeHandoff({ runId: "run-005", issue: { key: "x" } }, runsRoot),
      /schemaVersion/,
    );
    assert.throws(
      () => writeHandoff({ schemaVersion: LEDGER_SCHEMA_VERSION, runId: "../escape" }, runsRoot),
      /Invalid run id/,
    );
  });
});

test("atomic state writes leave no temp files behind", (t) => {
  withTempRuns(t, (runsRoot) => {
    createRun("run-006", runsRoot);
    const dir = path.join(runsRoot, "run-006");
    writeStateAtomically(
      {
        schemaVersion: LEDGER_SCHEMA_VERSION,
        runId: "run-006",
        phase: "checking",
        attempts: 1,
      },
      dir,
    );
    const leftovers = readdirSync(dir).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);

    const raw = readFileSync(path.join(dir, "state.json"), "utf8");
    assert.equal(JSON.parse(raw).phase, "checking");
  });
});

test("appendEvent timestamps each record and keeps JSONL order", (t) => {
  withTempRuns(t, (runsRoot) => {
    createRun("run-007", runsRoot);
    appendEvent({ type: "custom.a", runId: "run-007" }, runsRoot);
    appendEvent({ type: "custom.b", runId: "run-007" }, runsRoot);

    const events = readEvents("run-007", runsRoot);
    assert.deepEqual(
      events.map((event) => event.type),
      ["run.created", "custom.a", "custom.b"],
    );
    for (const event of events) {
      assert.ok(Number.isFinite(Date.parse(event.timestamp)));
    }
  });
});

test("readState and readHandoff return null before creation", (t) => {
  withTempRuns(t, (runsRoot) => {
    assert.equal(readState("missing-run", runsRoot), null);
    assert.equal(readHandoff("missing-run", runsRoot), null);
  });
});
