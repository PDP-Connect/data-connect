// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Updating a connector on desktop used to stop that source from syncing while its records were re-read: the SQLite
 * repair held the connection's write turn for every stream and wrote each stream in one transaction. The SQLite
 * repair now works the way the PostgreSQL one does: one page of one stream per write turn and per transaction, the
 * durable checkpoint moves in the same transaction as the page's writes, and the turn is given back between pages.
 *
 * These tests use the production store and the production queue (`record_derived_repair_pending`), a real SQLite
 * file, the production ingest path as the "sync", and the production People invitation write.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  __setRecordDerivedRepairHookForTest,
  __setSqliteRecordDerivedRepairPageRowsForTest,
  runRecordDerivedRepairRound,
} from "../server/record-derived-repair.ts";
import {
  backfillSqliteRecordSemanticTimesForManifest,
  ingestRecord,
  semanticTimePageSql,
  sqliteRepairSemanticTimesPage,
} from "../server/records.ts";
import { createPeopleInvite, listPeopleInvites } from "../server/stores/people-store.ts";
import { markRecordDerivedRepairPendingSqlite } from "../server/stores/record-derived-repair-store.ts";
import {
  CONNECTOR_ID,
  DRIFTED,
  EMITTED_AT,
  EXPECTED_AFTER_REPAIR,
  INSTANCE,
  insertInstance,
  insertRow,
  MANIFEST,
  OTHER_INSTANCE,
  pendingRow,
  seedDrifted,
  semanticTimes,
  target,
} from "./helpers/record-derived-repair-sqlite-seed.ts";

const system = systemScope("test record-derived repair");

const PAGE_ROWS = 4;

async function withDb(fn: () => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-repair-sqlite-paged-"));
  initDb(join(dir, "pdpp.sqlite"));
  __setSqliteRecordDerivedRepairPageRowsForTest(PAGE_ROWS);
  try {
    await fn();
  } finally {
    __setRecordDerivedRepairHookForTest(null);
    __setSqliteRecordDerivedRepairPageRowsForTest(null);
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
}

function recordRevisions(): { changes: number; versions: string } {
  const db = getDb();
  const changes = db.prepare("SELECT COUNT(*) AS n FROM record_changes").get<{ n: number }>()?.n ?? 0;
  const versions = db
    .prepare("SELECT group_concat(version) AS v FROM (SELECT version FROM records ORDER BY id)")
    .get<{ v: string }>()?.v;
  return { changes: Number(changes), versions: String(versions) };
}

test("the paged repair stores exactly the dates the whole-stream transaction stored", () =>
  withDb(async () => {
    await seedDrifted();
    const result = await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });
    assert.deepEqual(result, { attempted: 1, completed: 1, failed: 0, incomplete: false });
    assert.deepEqual(semanticTimes(), EXPECTED_AFTER_REPAIR);
    assert.equal(pendingRow(), null);
  }));

test("repair fills an empty event date, keeps a date that already follows the declared field, and moves one that does not", () =>
  withDb(async () => {
    await seedDrifted();
    const eventAt = "2026-02-04T03:02:01.000Z";
    const staleAt = "2026-01-02T01:00:00.000Z";
    insertRow(INSTANCE, "empty-date", { id: "empty-date", received_at: eventAt }, "");
    insertRow(INSTANCE, "no-event", { id: "no-event" }, "");
    insertRow(INSTANCE, "unchanged-field", { id: "unchanged-field", received_at: eventAt }, eventAt);
    insertRow(INSTANCE, "changed-field", { id: "changed-field", received_at: eventAt }, staleAt);

    const result = await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });

    assert.deepEqual(result, { attempted: 1, completed: 1, failed: 0, incomplete: false });
    const dates = semanticTimes();
    assert.equal(dates["empty-date"], eventAt);
    assert.equal(dates["no-event"], "", "no event date to fill from");
    assert.equal(dates["unchanged-field"], eventAt, "a date that already follows the declared field does not move");
    assert.equal(dates["changed-field"], eventAt, "a date stored from another field follows the declared field");
    assert.equal(pendingRow(), null);
  }));

test("the paged repair and the direct registration backfill agree on identical rows", async () => {
  let paged: Record<string, string> = {};
  await withDb(async () => {
    await seedDrifted();
    await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });
    paged = semanticTimes();
  });
  await withDb(async () => {
    await seedDrifted({ queue: false });
    await backfillSqliteRecordSemanticTimesForManifest(MANIFEST as never);
    assert.deepEqual(semanticTimes(), paged);
  });
});

test("the repair writes one page per write turn and moves the checkpoint with each page", () =>
  withDb(async () => {
    await seedDrifted();
    const seen: Array<{ checkpoint: string | null; drifted: number }> = [];
    __setRecordDerivedRepairHookForTest((point) => {
      if (point === "before-page") {
        seen.push({
          checkpoint: pendingRow()?.after_record_key ?? null,
          drifted: Object.values(semanticTimes()).filter((value) => value === DRIFTED).length,
        });
      }
    });
    await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });
    // Nine live rows at four a page: three pages. Each starts after the one before it committed, and the deleted
    // row is never read, so it stays as it was.
    assert.deepEqual(seen, [
      { checkpoint: null, drifted: 9 },
      { checkpoint: "k04", drifted: 5 },
      { checkpoint: "k08", drifted: 1 },
    ]);
    assert.equal(semanticTimes().k09, DRIFTED);
  }));

test("a sync that arrives while a page holds the write turn is saved before the next page starts", () =>
  withDb(async () => {
    await seedDrifted();
    const events: string[] = [];
    let page = 0;
    let sync: Promise<unknown> = Promise.resolve();
    let checkpointWhenSyncSaved: string | null | undefined;
    __setRecordDerivedRepairHookForTest((point) => {
      if (point !== "before-page") return;
      page += 1;
      events.push(`page ${String(page)} starts`);
      if (page === 1) {
        sync = ingestRecord(target, {
          data: { id: "k03", received_at: "2027-07-07T00:00:00.000Z" },
          emitted_at: EMITTED_AT,
          key: "k03",
          stream: "messages",
        }).then(() => {
          checkpointWhenSyncSaved = pendingRow()?.after_record_key;
          events.push("sync saved");
        });
      }
    });
    await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });
    await sync;
    assert.deepEqual(events, ["page 1 starts", "sync saved", "page 2 starts", "page 3 starts"]);
    // The task still had work when the sync was saved: the first page had committed, nothing more.
    assert.equal(checkpointWhenSyncSaved, "k04");
    assert.equal(semanticTimes().k03, "2027-07-07T00:00:00.000Z");
  }));

test("a sync that starts and finishes between two pages is saved while the task still has work", () =>
  withDb(async () => {
    await seedDrifted();
    let saved: { checkpoint: string | null | undefined; drifted: number } | null = null;
    let page = 0;
    __setRecordDerivedRepairHookForTest(async (point) => {
      if (point !== "after-page") return;
      page += 1;
      if (page !== 1) return;
      await ingestRecord(target, {
        data: { id: "k05", received_at: "2028-08-08T00:00:00.000Z" },
        emitted_at: EMITTED_AT,
        key: "k05",
        stream: "messages",
      });
      saved = {
        checkpoint: pendingRow()?.after_record_key,
        drifted: Object.values(semanticTimes()).filter((value) => value === DRIFTED).length,
      };
    });
    await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });
    // Still to do: k06, k07, k08 and the deleted k09, which no page reads (k05 was just saved with its own date).
    assert.deepEqual(saved, { checkpoint: "k04", drifted: 4 });
    assert.equal(semanticTimes().k05, "2028-08-08T00:00:00.000Z");
    assert.equal(pendingRow(), null);
  }));

test("the event loop runs a full turn between pages, so timers and I/O are not starved by a chain of pages", () =>
  withDb(async () => {
    await seedDrifted();
    const events: string[] = [];
    let page = 0;
    __setRecordDerivedRepairHookForTest((point) => {
      if (point !== "before-page") return;
      page += 1;
      events.push(`page ${String(page)}`);
      if (page === 1) {
        setImmediate(() => events.push("immediate"));
      }
    });
    await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });
    const first = events.indexOf("page 1");
    const second = events.indexOf("page 2");
    assert.ok(events.indexOf("immediate") > first && events.indexOf("immediate") < second, events.join(", "));
  }));

test("an update saved between pages wins over the page that would have repaired its row, and an invitation is unaffected", () =>
  withDb(async () => {
    await seedDrifted();
    const now = Math.floor(Date.now() / 1000);
    getDb()
      .prepare(
        "INSERT INTO people(person_id, subject_id, name, is_admin, created_at) VALUES ('person_admin', 'subject_admin', 'Admin', 1, ?)"
      )
      .run(now);
    getDb()
      .prepare(
        "INSERT INTO people_install_state(singleton, inviting_allowed_at) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET inviting_allowed_at = excluded.inviting_allowed_at"
      )
      .run(now);
    const before = recordRevisions();
    let invited: Awaited<ReturnType<typeof createPeopleInvite>> = null;
    let page = 0;
    __setRecordDerivedRepairHookForTest(async (point) => {
      if (point === "after-page" && page === 1) {
        // Between page 1 (k01..k04) and page 2 (k05..k08): the next page has not read k06 yet.
        await ingestRecord(target, {
          data: { id: "k06", received_at: "2030-01-01T00:00:00.000Z" },
          emitted_at: EMITTED_AT,
          key: "k06",
          stream: "messages",
        });
      }
      if (point === "before-page") {
        page += 1;
        if (page === 2) {
          // The page holds the write turn of this connection; an invitation is not a write to it.
          invited = await createPeopleInvite("subject_admin", "Maya");
        }
      }
    });
    await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });
    assert.equal(semanticTimes().k06, "2030-01-01T00:00:00.000Z");
    assert.ok(invited, "the invitation was refused while a page held the connection's write turn");
    assert.deepEqual(
      (await listPeopleInvites()).map((invite) => invite.name),
      ["Maya"]
    );
    // Only the saved record gained a version; the repair appended no record change and no version of its own.
    const after = recordRevisions();
    assert.equal(after.changes, before.changes + 1);
    assert.deepEqual(
      Object.fromEntries(Object.entries(semanticTimes()).filter(([key]) => key !== "k06")),
      Object.fromEntries(Object.entries(EXPECTED_AFTER_REPAIR).filter(([key]) => key !== "k06"))
    );
  }));

test("a stop between pages writes nothing more and leaves the checkpoint where the last page put it", () =>
  withDb(async () => {
    await seedDrifted();
    const controller = new AbortController();
    let page = 0;
    __setRecordDerivedRepairHookForTest((point) => {
      if (point === "before-page") page += 1;
      if (point === "after-page" && page === 1) controller.abort(new Error("repair stopped at its bound"));
    });
    const result = await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID, signal: controller.signal });
    assert.deepEqual(result, { attempted: 1, completed: 0, failed: 1, incomplete: false });
    assert.equal(page, 1);
    assert.deepEqual(pendingRow()?.after_record_key, "k04");
    assert.equal(pendingRow()?.attempts, 1);
    assert.match(String(pendingRow()?.last_error), /repair stopped at its bound/);
    const stored = semanticTimes();
    assert.equal(stored.k01, EXPECTED_AFTER_REPAIR.k01);
    assert.equal(stored.k04, EXPECTED_AFTER_REPAIR.k04);
    assert.equal(stored.k05, DRIFTED);
  }));

test("a stop that lands while a page holds the write turn rolls that page back, writes and checkpoint together", () =>
  withDb(async () => {
    await seedDrifted();
    const controller = new AbortController();
    let page = 0;
    __setRecordDerivedRepairHookForTest((point) => {
      if (point !== "before-page") return;
      page += 1;
      if (page === 2) controller.abort(new Error("repair stopped at its bound"));
    });
    const result = await runRecordDerivedRepairRound(system, {
      connectorId: CONNECTOR_ID,
      signal: controller.signal,
      stopGraceMs: 1000,
    });
    assert.equal(result.failed, 1);
    assert.equal(pendingRow()?.after_record_key, "k04");
    const stored = semanticTimes();
    assert.equal(stored.k04, EXPECTED_AFTER_REPAIR.k04);
    assert.equal(stored.k05, DRIFTED, "the stopped page wrote after the stop");
    assert.equal(stored.k08, DRIFTED);
  }));

test("a publication that re-queues the stream mid-repair stops the old job's page, which writes nothing", () =>
  withDb(async () => {
    await seedDrifted();
    let page = 0;
    __setRecordDerivedRepairHookForTest((point) => {
      if (point === "before-page") page += 1;
      if (point === "after-page" && page === 1) {
        markRecordDerivedRepairPendingSqlite(
          { connectorId: CONNECTOR_ID, connectorInstanceId: INSTANCE, stream: "messages" },
          new Date().toISOString()
        );
      }
    });
    const stale = await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });
    assert.deepEqual(stale, { attempted: 1, completed: 0, failed: 0, incomplete: true });
    assert.equal(pendingRow()?.after_record_key, null, "the new job starts from the beginning");
    assert.equal(semanticTimes().k05, DRIFTED, "the old job's second page wrote under the new job");
    __setRecordDerivedRepairHookForTest(null);
    const fresh = await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });
    assert.equal(fresh.completed, 1);
    assert.deepEqual(semanticTimes(), EXPECTED_AFTER_REPAIR);
  }));

test("only the queued connection and stream are repaired", () =>
  withDb(async () => {
    await seedDrifted();
    insertInstance(OTHER_INSTANCE);
    insertRow(OTHER_INSTANCE, "x01", { id: "x01", received_at: "2026-02-01T00:00:00.000Z" }, DRIFTED);
    await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });
    assert.equal(semanticTimes().k01, EXPECTED_AFTER_REPAIR.k01);
    assert.deepEqual(semanticTimes(OTHER_INSTANCE), { x01: DRIFTED });
  }));

test("a stream that left the manifest completes its row without touching records, and a missing manifest keeps it", () =>
  withDb(async () => {
    await seedDrifted();
    markRecordDerivedRepairPendingSqlite(
      { connectorId: CONNECTOR_ID, connectorInstanceId: INSTANCE, stream: "gone" },
      new Date().toISOString()
    );
    const done = await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });
    assert.deepEqual(done, { attempted: 2, completed: 2, failed: 0, incomplete: false });
    assert.equal(pendingRow(), null);
    // A queue row whose connector has no registered manifest stays queued, with the failure on it.
    markRecordDerivedRepairPendingSqlite(
      { connectorId: "ghost_connector", connectorInstanceId: "cin_ghost", stream: "messages" },
      new Date().toISOString()
    );
    const missing = await runRecordDerivedRepairRound(system, { connectorId: "ghost_connector" });
    assert.deepEqual(missing, { attempted: 1, completed: 0, failed: 1, incomplete: false });
    const ghost = getDb()
      .prepare("SELECT attempts, last_error FROM record_derived_repair_pending WHERE connector_instance_id = 'cin_ghost'")
      .get<{ attempts: number; last_error: string }>();
    assert.equal(ghost?.attempts, 1);
    assert.match(String(ghost?.last_error), /registered connector manifest is missing/);
  }));

test("the deadline stops a repair between pages and the next round resumes from the checkpoint", (t) =>
  withDb(async () => {
    await seedDrifted();
    // The test moves the clock, so a slow machine cannot reach the deadline before the first page.
    let clock = Date.now();
    t.mock.method(Date, "now", () => clock);
    let page = 0;
    __setRecordDerivedRepairHookForTest((point) => {
      if (point === "before-page") page += 1;
      if (point === "after-page" && page === 1) clock += 10;
    });
    const first = await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID, maxDurationMs: 10 });
    assert.equal(first.incomplete, true);
    assert.equal(first.completed, 0);
    assert.equal(pendingRow()?.after_record_key, "k04");
    // Rewind a row the first round already repaired: a resume that starts after the checkpoint leaves it alone.
    getDb()
      .prepare("UPDATE records SET semantic_time = ? WHERE connector_instance_id = ? AND record_key = 'k01'")
      .run(DRIFTED, INSTANCE);
    __setRecordDerivedRepairHookForTest(null);
    const second = await runRecordDerivedRepairRound(system, { connectorId: CONNECTOR_ID });
    assert.equal(second.completed, 1);
    assert.equal(semanticTimes().k01, DRIFTED, "the second round started over instead of from the checkpoint");
    assert.equal(semanticTimes().k08, EXPECTED_AFTER_REPAIR.k08);
  }));

test("a page seeks from the checkpoint through the index, so the cost of a page does not grow with the stream", () =>
  withDb(async () => {
    await seedDrifted();
    const plan = (afterRecordKey: string | null) =>
      getDb()
        .prepare(`EXPLAIN QUERY PLAN ${semanticTimePageSql(afterRecordKey)}`)
        .all<{ detail: string }>(CONNECTOR_ID, INSTANCE, "messages", ...(afterRecordKey === null ? [] : [afterRecordKey]), 4)
        .map((row) => row.detail)
        .join("; ");
    const first = plan(null);
    const later = plan("k04");
    assert.doesNotMatch(first, /TEMP B-TREE/, first);
    assert.match(later, /record_key>\?/, `a later page scans from the start of the stream: ${later}`);
    assert.doesNotMatch(later, /TEMP B-TREE|SCAN/, later);
  }));

test("the install-wide repair refuses one person's scope and a forged one before it reads or writes, on the round and on the page", () =>
  withDb(async () => {
    await seedDrifted();
    const person = personScopeFromCheckedSubject("owner_local", "owner_session");
    const forged = { kind: "system", purpose: "forged" };
    const before = { pending: pendingRow(), times: semanticTimes() };
    const repairFacts = {
      consentTimeField: "received_at",
      cursorField: "received_at",
      eventTimeField: "received_at",
      stream: "messages",
    };
    for (const wrong of [person, forged, undefined]) {
      await assert.rejects(runRecordDerivedRepairRound(wrong as never, { connectorId: CONNECTOR_ID }), TypeError);
      assert.throws(
        () =>
          sqliteRepairSemanticTimesPage(wrong as never, {
            afterRecordKey: null,
            connectorId: CONNECTOR_ID,
            connectorInstanceId: INSTANCE,
            facts: repairFacts,
            pageRows: PAGE_ROWS,
          }),
        TypeError
      );
    }
    assert.deepEqual({ pending: pendingRow(), times: semanticTimes() }, before);
    // The scope the round holds is the one the page takes: with it the same page call writes.
    const page = sqliteRepairSemanticTimesPage(system, {
      afterRecordKey: null,
      connectorId: CONNECTOR_ID,
      connectorInstanceId: INSTANCE,
      facts: repairFacts,
      pageRows: PAGE_ROWS,
    });
    assert.deepEqual(page, { done: false, lastRecordKey: "k04", updated: 4 });
    assert.equal(semanticTimes().k04, EXPECTED_AFTER_REPAIR.k04);
  }));
