import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("historical storage migration 7 keeps the statement older databases recorded", async () => {
  const src = await readFile(new URL("../server.ts", import.meta.url), "utf8");
  const start = src.indexOf("bb.storage.migrate(db, [");
  assert.ok(start >= 0, "storage migration array not found");
  const seg = src.slice(start, src.indexOf("]);", start));
  const statements = [...seg.matchAll(/"((?:CREATE|ALTER)[^"]*)"/g)].map((match) => match[1]);
  // Statement 7 was already applied by released databases; editing it breaks every upgraded instance.
  // New columns belong in an appended migration or in the ALTER fallback below the array.
  assert.equal(
    statements[7],
    "CREATE TABLE IF NOT EXISTS planning_stage_records (session_id TEXT NOT NULL, stage TEXT NOT NULL, generation INTEGER NOT NULL, version INTEGER NOT NULL, attempt INTEGER NOT NULL, status TEXT NOT NULL, workflow_run_id TEXT, output TEXT, receipt TEXT, error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER, PRIMARY KEY (session_id, stage, generation, attempt))",
  );
  assert.match(src, /ALTER TABLE planning_stage_records ADD COLUMN failure_class TEXT/);
  assert.match(src, /ALTER TABLE planning_stage_records ADD COLUMN failure_note TEXT/);
});
