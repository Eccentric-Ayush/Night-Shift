import assert from "node:assert/strict";
import test from "node:test";

import {
  capitalizeWords,
  countWords,
  formatBytes,
  formatDuration,
  greetingFor,
  normalizeEmail,
  parseSemver,
  readingTime,
  slugify,
  summarizeTasks,
  titleCase,
  truncate,
} from "../src/index.js";

test("greetingFor keeps the caller's original name", () => {
  assert.equal(greetingFor("Ada"), "Hello, Ada!");
});

test("slugify creates a URL-safe slug", () => {
  assert.equal(slugify("Hello, World/Omega"), "hello-world-omega");
});

test("countWords counts non-empty whitespace-separated words", () => {
  assert.equal(countWords("one two three"), 3);
  assert.equal(countWords("  "), 0);
});

test("truncate shortens only strings over the limit", () => {
  assert.equal(truncate("omega", 10), "omega");
  assert.equal(truncate("omega", 4), "ome…");
});

test("titleCase capitalizes each word", () => {
  assert.equal(titleCase("night SHIFT"), "Night Shift");
});

test("normalizeEmail trims and lowercases an address", () => {
  assert.equal(normalizeEmail("  Ada@Example.COM "), "ada@example.com");
});

test("readingTime returns whole minutes", () => {
  assert.equal(readingTime("one two three"), "1 minute(s)");
});

test("formatBytes reports binary kilobytes", () => {
  assert.equal(formatBytes(2048), "2.0 KiB");
});

test("summarizeTasks reports completed tasks", () => {
  assert.equal(
    summarizeTasks([
      { done: true },
      { done: false },
    ]),
    "1/2 tasks complete",
  );
});

test("parseSemver converts numeric version components", () => {
  assert.deepEqual(parseSemver("1.2.3"), {
    major: 1,
    minor: 2,
    patch: 3,
  });
});

test("capitalizeWords uppercases each word", () => {
  assert.equal(capitalizeWords("night shift"), "NIGHT SHIFT");
});

test("formatDuration splits seconds into minutes and seconds", () => {
  assert.equal(formatDuration(125), "2m 5s");
});
