// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The process that re-reads a connector's records after an update is killed, between two pages and in the middle of
 * one. After the restart the next round finishes the job from the last committed page: no row is skipped, none keeps
 * a value an unfinished page wrote, and no work already committed is done twice.
 *
 * A real child process runs the production repair round on a real SQLite file and is SIGKILLed by the crash
 * harness at a named boundary (`record-derived-repair:in-page`, between a page's writes and its COMMIT, and
 * `record-derived-repair:after-page`, after the page committed and gave back the connection's write turn). The
 * parent then reopens the file. Limit: SIGKILL keeps the kernel page cache, so this proves recovery from a process
 * crash, not power loss.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { systemScope } from "../server/person-scope.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { runRecordDerivedRepairRound } from "../server/record-derived-repair.ts";
import { type CrashChildExit, spawnCrashChild } from "./helpers/crash-harness.ts";
import {
  CONNECTOR_ID,
  DRIFTED,
  EXPECTED_AFTER_REPAIR,
  pendingRow,
  seedDrifted,
  semanticTimes,
} from "./helpers/record-derived-repair-sqlite-seed.ts";

const system = systemScope("test record-derived repair");

const CHILD = join(import.meta.dirname, "fixtures/crash/record-derived-repair-child.ts");
const PAGE_ROWS = 4;

async function withSeededFile(run: (dbPath: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-repair-sqlite-crash-"));
  const dbPath = join(dir, "pdpp.sqlite");
  initDb(dbPath);
  try {
    await seedDrifted();
    closeDb();
    await run(dbPath);
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
}

/** Run the repair in a child, let `pagesBeforeKill - 1` pages pass the point, and SIGKILL it on the next. */
async function killAtPoint(dbPath: string, point: string, pagesBeforeKill: number): Promise<CrashChildExit> {
  const child = spawnCrashChild(CHILD, { args: [dbPath, CONNECTOR_ID, String(PAGE_ROWS)], points: [point] });
  for (let reached = 1; reached < pagesBeforeKill; reached += 1) {
    await child.parked(point);
    child.resume();
  }
  await child.parked(point);
  const exit = await child.kill();
  assert.equal(exit.signal, "SIGKILL");
  return exit;
}

function reopen(dbPath: string): void {
  initDb(dbPath);
}

function revisionCounts(): { changes: number; versions: string } {
  const db = getDb();
  return {
    changes: Number(db.prepare("SELECT COUNT(*) AS n FROM record_changes").get<{ n: number }>()?.n),
    versions: String(
      db.prepare("SELECT group_concat(version) AS v FROM (SELECT version FROM records ORDER BY id)").get<{ v: string }>()
        ?.v
    ),
  };
}

test("killed between two pages, the restart finishes from the committed checkpoint and repeats no finished page", () =>
  withSeededFile(async (dbPath) => {
    await killAtPoint(dbPath, "record-derived-repair:after-page", 1);
    reopen(dbPath);
    const before = revisionCounts();
    assert.equal(pendingRow()?.after_record_key, "k04");
    assert.equal(semanticTimes().k04, EXPECTED_AFTER_REPAIR.k04);
    assert.equal(semanticTimes().k05, DRIFTED);
    // A row before the checkpoint that drifts again must stay as it is: the restart starts after the checkpoint.
    getDb().prepare("UPDATE records SET semantic_time = ? WHERE record_key = 'k01'").run(DRIFTED);
    const result = await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });
    assert.deepEqual(result, { attempted: 1, completed: 1, failed: 0, incomplete: false });
    assert.deepEqual(semanticTimes(), { ...EXPECTED_AFTER_REPAIR, k01: DRIFTED });
    assert.equal(pendingRow(), null);
    assert.deepEqual(revisionCounts(), before, "the repair appended a record change or a version");
  }));

test("killed inside a page, between its writes and its commit, the page is rolled back whole and the restart redoes it", () =>
  withSeededFile(async (dbPath) => {
    await killAtPoint(dbPath, "record-derived-repair:in-page", 2);
    reopen(dbPath);
    const before = revisionCounts();
    // Page 1 committed. Page 2's writes and its checkpoint move were in the open transaction: none of them stayed.
    assert.equal(pendingRow()?.after_record_key, "k04");
    assert.equal(semanticTimes().k04, EXPECTED_AFTER_REPAIR.k04);
    for (const key of ["k05", "k06", "k07", "k08"]) {
      assert.equal(semanticTimes()[key], DRIFTED, `${key} kept a value from the unfinished page`);
    }
    const result = await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });
    assert.deepEqual(result, { attempted: 1, completed: 1, failed: 0, incomplete: false });
    assert.deepEqual(semanticTimes(), EXPECTED_AFTER_REPAIR);
    assert.equal(pendingRow(), null);
    assert.deepEqual(revisionCounts(), before);
  }));

test("killed inside the first page, nothing is written and the restart repairs every row", () =>
  withSeededFile(async (dbPath) => {
    await killAtPoint(dbPath, "record-derived-repair:in-page", 1);
    reopen(dbPath);
    assert.equal(pendingRow()?.after_record_key, null);
    assert.ok(Object.entries(semanticTimes()).every(([key, value]) => key === "k10" || value === DRIFTED));
    const result = await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });
    assert.equal(result.completed, 1);
    assert.deepEqual(semanticTimes(), EXPECTED_AFTER_REPAIR);
  }));
