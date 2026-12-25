// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The minute's round of the record-column repair works for most of that minute. So it is no part of the maintenance
 * sweep, which waits for its slowest phase; it never works beside another repair, and it ends at a page.
 */

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { createRecordDerivedRepairSweep, runConnectorMaintenanceSweep } from "../server/connector-maintenance-sweep.ts";
import { closeDb, initDb } from "../server/db.ts";
import { systemScope } from "../server/person-scope.ts";
import {
  __setRecordDerivedRepairHookForTest,
  __setSqliteRecordDerivedRepairPageRowsForTest,
  runRecordDerivedRepairRound,
} from "../server/record-derived-repair.ts";
import { CONNECTOR_ID, EXPECTED_AFTER_REPAIR, pendingRow, seedDrifted, semanticTimes } from "./helpers/record-derived-repair-sqlite-seed.ts";

/** A connection with a queued repair of three pages; `atFirstPage` runs once, before the first. */
async function queued(t: TestContext, atFirstPage: () => Promise<void> | void) {
  initDb(":memory:");
  __setSqliteRecordDerivedRepairPageRowsForTest(4);
  t.after(() => {
    __setRecordDerivedRepairHookForTest(null);
    __setSqliteRecordDerivedRepairPageRowsForTest(null);
    closeDb();
  });
  await seedDrifted();
  const pages = { atWork: 0, most: 0, started: 0 };
  __setRecordDerivedRepairHookForTest(async (point) => {
    if (point === "before-page") {
      pages.started += 1;
      pages.atWork += 1;
      pages.most = Math.max(pages.most, pages.atWork);
      if (pages.started === 1) await atFirstPage();
    } else if (point === "after-page") {
      pages.atWork -= 1;
    }
  });
  return pages;
}

test("the maintenance sweep ends while a repair is at work, and a second tick does nothing", async (t) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let reached = () => {};
  const atPage = new Promise<void>((resolve) => (reached = resolve));
  const pages = await queued(t, () => (reached(), held));
  const sweep = createRecordDerivedRepairSweep();
  const round = sweep.run();
  await atPage;
  await runConnectorMaintenanceSweep({ runEvidenceSweep: async () => undefined });
  await sweep.run();
  assert.equal(pages.started, 1);
  release();
  await round;
  assert.equal(pages.most, 1);
  assert.deepEqual(semanticTimes(), EXPECTED_AFTER_REPAIR);
  assert.equal(pendingRow(), null);
});

test("the round gives way to an install's repair, which goes on from its last page", async (t) => {
  let install: ReturnType<typeof runRecordDerivedRepairRound> | undefined;
  const pages = await queued(t, () => {
    install = runRecordDerivedRepairRound(systemScope("test record-derived repair"), { connectorId: CONNECTOR_ID });
  });
  await createRecordDerivedRepairSweep().run();
  assert.equal(pages.started, 1, "one page, then the install's turn");
  assert.ok(pendingRow()?.after_record_key, "the place it reached is kept");
  assert.deepEqual(await install, { attempted: 1, completed: 1, failed: 0, incomplete: false });
  assert.equal(pages.most, 1);
  assert.deepEqual(semanticTimes(), EXPECTED_AFTER_REPAIR);
});

test("a stop ends the round at its page and records no failure", async (t) => {
  const pages = await queued(t, () => sweep.stop());
  const sweep = createRecordDerivedRepairSweep();
  await sweep.run();
  await sweep.run();
  assert.equal(pages.started, 1);
  assert.equal(pendingRow()?.attempts, 0);
});
