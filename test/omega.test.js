import test from "node:test";
import assert from "node:assert/strict";
import { unwrapOmegaResult } from "../src/omega.js";

function response(result, status = "succeeded") {
  return {
    exitCode: status === "succeeded" ? 0 : 1,
    stdout: JSON.stringify({ status, result }),
    stderr: "",
    timedOut: false,
  };
}

test("Omega adapter preserves successful Tirion output", () => {
  const result = unwrapOmegaResult(response({
    exitCode: 0,
    stdout: "ADAPTER_OK",
    stderr: "",
    timedOut: false,
  }));

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "ADAPTER_OK");
  assert.equal(result.timedOut, false);
});

test("Omega adapter preserves provider failure", () => {
  const result = unwrapOmegaResult(response({
    exitCode: 75,
    stderr: "Provider unavailable",
  }, "failed"));

  assert.equal(result.exitCode, 75);
});

test("Omega adapter handles child timeout", () => {
  const result = unwrapOmegaResult(response({
    timedOut: true,
  }, "failed"));

  assert.equal(result.exitCode, 143);
  assert.equal(result.timedOut, true);
});

test("Omega adapter handles supervisor timeout", () => {
  const result = unwrapOmegaResult({
    timedOut: true,
  });

  assert.equal(result.exitCode, 143);
  assert.equal(result.timedOut, true);
});

test("Omega adapter handles cancellation", () => {
  const result = unwrapOmegaResult(response({
    cancelled: true,
  }, "cancelled"));

  assert.equal(result.exitCode, 130);
});

test("Omega adapter rejects malformed JSON", () => {
  assert.throws(
    () => unwrapOmegaResult({
      stdout: "invalid JSON",
      timedOut: false,
    }),
    /Invalid Omega JSON/
  );
});

test("Omega adapter rejects missing subagent result", () => {
  assert.throws(
    () => unwrapOmegaResult(response(undefined, "failed")),
    /did not return a subagent result/
  );
});

test("Omega adapter rejects inconsistent success", () => {
  assert.throws(
    () => unwrapOmegaResult(response({
      exitCode: 0,
    }, "failed")),
    /did not report success/
  );
});