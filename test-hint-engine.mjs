import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createHintEngine } from "./web/src/lib/hint-engine.ts";

const catalog = JSON.parse(readFileSync(new URL("./web/public/hint-catalog.json", import.meta.url), "utf8"));
const engine = createHintEngine([catalog]);

function texts(line) {
  const result = engine.complete(line);
  assert.equal(result.suppressed, false, `${line} should not be suppressed`);
  return result.candidates.map((candidate) => candidate.text);
}

test("docker ps exposes container flags", () => {
  const candidates = texts("docker ps ");
  assert.ok(candidates.includes("--all"));
  assert.ok(candidates.includes("--filter"));
  assert.ok(candidates.includes("--format"));
  assert.ok(!candidates.includes("-a"));
});

test("claude --effort completes literal values", () => {
  assert.deepEqual(texts("claude --effort "), ["low", "medium", "high", "xhigh", "max"]);
});

test("sudo wrapper reaches the wrapped command", () => {
  assert.deepEqual(texts("sudo docker ps "), texts("docker ps "));
});

test("quotes suppress unsafe syntax", () => {
  const result = engine.complete('docker ps "');
  assert.equal(result.suppressed, true);
  assert.deepEqual(result.candidates, []);
});

test("used non-repeatable flags are not offered again", () => {
  const candidates = texts("docker ps --all ");
  assert.ok(!candidates.includes("--all"));
  assert.ok(candidates.includes("--filter"));
});

test("partial flag inserts only the missing suffix", () => {
  const result = engine.complete("docker ps --");
  const all = result.candidates.find((candidate) => candidate.text === "--all");
  assert.ok(all);
  assert.equal(all.insert, "all");
});
