import test from "node:test";
import assert from "node:assert/strict";
import { classifyFailure, failureNote } from "../lib/telemetry.ts";

test("classifyFailure buckets common failure texts deterministically", () => {
  assert.equal(classifyFailure("Protected path guard: src/a.ts was modified"), "protected_path");
  assert.equal(classifyFailure("command timed out after 10 minutes"), "timeout");
  assert.equal(classifyFailure("ENOENT: no such file or directory"), "environment");
  assert.equal(classifyFailure("Plan lint failed: task_protected_overlap"), "plan_lint");
  assert.equal(classifyFailure("Rejected at review: rename this"), "review");
  assert.equal(classifyFailure("Preview build failed"), "verification");
  assert.equal(classifyFailure("verification command exited 1"), "verification");
  assert.equal(classifyFailure("something odd"), "other");
  assert.equal(classifyFailure(""), "other");
});

test("failureNote collapses whitespace and truncates", () => {
  assert.equal(failureNote("  a\n  b  "), "a b");
  assert.equal(failureNote("x".repeat(20), 10).length, 10);
  assert.match(failureNote("x".repeat(20), 10), /…$/);
});
