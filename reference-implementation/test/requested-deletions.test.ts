// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A source's sync only asks for a deletion; its complete end decides, on both databases. Many at once are held until
 * the owner answers, and a record that the source sends again is never deleted by an older request.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { publishConnectorActivation } from "../server/connector-install/activation-authority.ts";
import { classifyUpdate } from "../server/connector-install/update-classifier.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
import {
  closePostgresStorage,
  initPostgresStorage,
  postgresQuery,
  withPostgresTransaction,
} from "../server/postgres-storage.ts";
import {
  deleteAllRecords,
  deleteAllRecordsForConnector,
  deleteConnectionRecordRowsPostgres,
  deleteRecord,
  ingestRecord,
  ingestRecords,
} from "../server/records.ts";
import { applyApprovedDeletions } from "../server/requested-deletions.ts";
import { issueCollectionRunSequence } from "../server/stores/collection-revision-store.ts";
import {
  answerHeldDeletions,
  askDeletionPostgres,
  askDeletionSqlite,
  readRequestedDeletionNotices,
  settleDeletionsPostgres,
} from "../server/stores/requested-deletion-store.ts";
import {
  writePostgresRunHistoryForSpineEvent,
  writeSqliteRunHistoryForSpineEvent,
} from "../server/stores/run-history-writer.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const TEST_SCOPE = systemScope("test");

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const SYSTEM = systemScope("test of requested deletions");
const OWNER = personScopeFromCheckedSubject("owner", "owner_session");
const CONNECTOR = "likes-source";
const LIKES = "likes";

type Backend = "postgres" | "sqlite";
type Row = Record<string, unknown>;
let count = 0;
let clock = Date.parse("2026-01-01T00:00:00.000Z");
function later(): string {
  clock += 1000;
  return new Date(clock).toISOString();
}
const keys = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, index) => `r${String(from + index).padStart(3, "0")}`);

class Source {
  readonly id = `cin_deletions_${++count}`;
  readonly backend: Backend;
  readonly target = { connector_id: CONNECTOR, connector_instance_id: this.id };

  constructor(backend: Backend) {
    this.backend = backend;
  }

  async sql(text: string, params: unknown[] = []): Promise<Row[]> {
    if (this.backend === "sqlite") {
      const statement = getDb().prepare(text);
      if (/^\s*SELECT/iu.test(text)) {
        return statement.all(...params) as Row[];
      }
      statement.run(...params);
      return [];
    }
    let index = 0;
    return (await postgresQuery(text.replace(/\?/gu, () => `$${++index}`), params)).rows as Row[];
  }

  async create(): Promise<this> {
    await this.sql(
      "INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, '{}', ?) ON CONFLICT DO NOTHING",
      [CONNECTOR, later()]
    );
    await this.sql(
      `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at)
       VALUES (?, 'owner', ?, 'Likes', 'active', 'account', ?, '{}', ?, ?)`,
      [this.id, CONNECTOR, this.id, later(), later()]
    );
    return this;
  }

  async event(runId: string, eventType: string, data: Row = {}, actorType = "runtime"): Promise<void> {
    const event = {
      actorType,
      connectorId: CONNECTOR,
      connectorInstanceId: this.id,
      data,
      eventType,
      occurredAt: later(),
      runId,
      status: { "run.cancelled": "cancelled", "run.completed": "succeeded", "run.failed": "failed" }[eventType] ?? "started",
    };
    if (this.backend === "sqlite") {
      getDb().transaction(() => writeSqliteRunHistoryForSpineEvent(SYSTEM, event))();
    } else {
      await withPostgresTransaction((client) => writePostgresRunHistoryForSpineEvent(SYSTEM, client, event));
    }
  }

  async start(): Promise<string> {
    const runId = `run_deletions_${++count}`;
    await this.event(runId, "run.started");
    return runId;
  }

  end(runId: string, how = "completed", data: Row = {}): Promise<void> {
    return this.event(runId, `run.${how}`, data);
  }

  async save(runId: string | undefined, ids: readonly string[], stream = LIKES, text = "same"): Promise<void> {
    const records = ids.map((id) => ({ data: { id, text }, emitted_at: later(), key: id, stream }));
    const outcomes = await ingestRecords(this.target, records, undefined, runId ? { runId } : {});
    assert.ok(outcomes.every(({ error }) => !error), JSON.stringify(outcomes.slice(0, 2)));
  }

  async ask(runId: string | undefined, ids: readonly string[], stream = LIKES, more: Row = {}): Promise<void> {
    for (const id of ids) {
      await ingestRecord(
        this.target,
        { emitted_at: later(), key: id, op: "delete", stream, ...more },
        runId ? { runId } : {}
      );
    }
  }

  /** A complete sync that asks for these deletions, and what follows from it. */
  async sync(ids: readonly string[], stream = LIKES): Promise<void> {
    const runId = await this.start();
    await this.ask(runId, ids, stream);
    await this.end(runId);
    await applyApprovedDeletions(TEST_SCOPE);
  }

  async live(stream = LIKES): Promise<string[]> {
    const rows = await this.sql(
      "SELECT record_key FROM records WHERE connector_instance_id = ? AND stream = ? AND deleted = FALSE ORDER BY record_key",
      [this.id, stream]
    );
    return rows.map((row) => String(row.record_key));
  }

  async states(): Promise<Record<string, number>> {
    const rows = await this.sql(
      "SELECT state, COUNT(*) AS n FROM connector_requested_deletions WHERE connector_instance_id = ? GROUP BY state",
      [this.id]
    );
    return Object.fromEntries(rows.map((row) => [String(row.state), Number(row.n)]));
  }

  async notice() {
    return (await readRequestedDeletionNotices(OWNER, [this.id])).get(this.id);
  }

  async answer(remove: boolean, scope = OWNER): Promise<number> {
    const decisionId = (await this.notice())?.decision_id ?? "";
    const covered = await answerHeldDeletions(
      scope,
      { connectorInstanceId: this.id, remove, decisionId },
      new Date().toISOString()
    );
    await applyApprovedDeletions(TEST_SCOPE);
    return covered;
  }
}

const CASES: Record<string, (source: Source) => Promise<void>> = {
  "a few deletions wait for the end of the sync, then apply": async (source) => {
    await source.save(undefined, keys(1, 20));
    const runId = await source.start();
    await source.ask(runId, keys(1, 5));
    await applyApprovedDeletions(TEST_SCOPE);
    assert.equal((await source.live()).length, 20, "nothing is deleted while the sync runs");
    assert.equal((await source.notice())?.waiting, 5);
    await source.end(runId);
    assert.equal(await applyApprovedDeletions(TEST_SCOPE), 5);
    assert.deepEqual(await source.live(), keys(6, 20));
    assert.deepEqual(await source.states(), {});
    assert.equal(await source.notice(), undefined);
  },
  "half applies, one more than half is held": async (source) => {
    await source.save(undefined, keys(1, 20));
    await source.sync(keys(1, 10));
    assert.equal((await source.live()).length, 10);
    await source.sync(keys(11, 16));
    assert.equal((await source.live()).length, 10);
    assert.deepEqual((await source.notice())?.held, [{ count: 6, peak: 20, stored: 10, stream: LIKES }]);
  },
  "up to five apply even when they are everything": async (source) => {
    await source.save(undefined, keys(1, 5));
    await source.sync(keys(1, 5));
    assert.deepEqual(await source.live(), []);
  },
  "ten individually small syncs cannot empty a source after an early deletion": async (source) => {
    await source.save(undefined, ["old"]);
    await source.sync(["old"]);
    await source.save(undefined, keys(1, 100));
    // This connection was empty when its triggers began, so its maintained totals are exact.
    await source.sql("INSERT INTO record_live_count_seeds (connector_instance_id, seeded_at) VALUES (?, ?)", [source.id, later()]);
    let first = 1;
    for (const size of [20, 16, 13, 11, 9, 8, 7, 6, 5, 5]) {
      await source.sync(keys(first, first + size - 1));
      first += size;
      assert.deepEqual(await source.live(), keys(Math.min(first, 50), 100));
    }
    assert.deepEqual((await source.notice())?.held, [{ count: 51, peak: 100, stored: 51, stream: LIKES }]);
  },
  "twenty groups of five still ask before the eleventh group after a canceled approval": async (source) => {
    await source.save(undefined, ["r001"]);
    const run = await source.start();
    await source.ask(run, ["r001"]);
    await source.end(run);
    await source.save(undefined, keys(1, 100));
    assert.equal(await applyApprovedDeletions(TEST_SCOPE), 0);
    for (let first = 1; first <= 100; first += 5) {
      await source.sync(keys(first, first + 4));
    }
    assert.deepEqual(await source.live(), keys(51, 100));
    assert.deepEqual((await source.notice())?.held, [{ count: 50, peak: 100, stored: 50, stream: LIKES }]);
  },
  "a temporary doubling can make a later small loss ask": async (source) => {
    await source.save(undefined, keys(1, 10));
    await source.save(undefined, keys(11, 20));
    await source.sync(keys(1, 10));
    assert.equal(await source.notice(), undefined);
    await source.sync(["r011"]);
    assert.deepEqual((await source.notice())?.held, [{ count: 1, peak: 20, stored: 10, stream: LIKES }]);
  },
  "a clean sync forgets expired samples without taking a new one": async (source) => {
    await source.save(undefined, keys(1, 10));
    await source.sync(["r001"]);
    await source.sql("UPDATE connector_deletion_peaks SET day = '2000-01-01' WHERE connector_instance_id = ?", [source.id]);
    await source.sync([]);
    assert.deepEqual(await source.sql("SELECT peak FROM connector_deletion_peaks WHERE connector_instance_id = ?", [source.id]), []);
  },
  "an early deletion cannot hide later growth and loss in the same sync": async (source) => {
    await source.save(undefined, ["old"]);
    await source.sync(["old"]);
    const run = await source.start();
    await source.save(run, keys(1, 100));
    await source.ask(run, keys(1, 50));
    await source.end(run);
    assert.equal(await applyApprovedDeletions(TEST_SCOPE), 50);
    await source.sync(["r051"]);
    assert.deepEqual((await source.notice())?.held, [{ count: 1, peak: 100, stored: 50, stream: LIKES }]);
  },
  "a canceled approval before an import and a returning key do not consume the allowance": async (source) => {
    await source.save(undefined, ["old"]);
    const run = await source.start();
    await source.ask(run, ["old"]);
    await source.end(run);
    await source.save(undefined, ["old", ...keys(1, 9)]);
    assert.equal(await applyApprovedDeletions(TEST_SCOPE), 0);
    await source.sync(keys(1, 5));
    await source.save(undefined, ["r001"]);
    await source.sync(["r006"]);
    assert.equal(await source.notice(), undefined);
    await source.sync(["r007"]);
    assert.deepEqual((await source.notice())?.held, [{ count: 1, peak: 10, stored: 5, stream: LIKES }]);
  },
  "two decisions ending together count pending approvals just once": async (source) => {
    await source.save(undefined, keys(1, 10));
    const a = await source.start();
    const b = await source.start();
    await source.ask(a, keys(1, 3));
    await source.ask(b, keys(4, 6));
    await Promise.all([source.end(a), source.end(b)]);
    assert.deepEqual(await source.states(), { approved: 3, held: 3 });
    const before = await source.notice();
    assert.deepEqual(before?.held, [{ count: 3, peak: 10, stored: 7, stream: LIKES }]);
    assert.equal(await applyApprovedDeletions(TEST_SCOPE), 3);
    assert.deepEqual(await source.notice(), before);
  },
  "the owner's answer resets only the approved kind, even before the worker runs": async (source) => {
    await source.save(undefined, keys(1, 20));
    await source.save(undefined, keys(1, 20), "lists");
    await source.sync(keys(1, 10));
    await source.sync(keys(1, 10), "lists");
    await source.sync(["r011"]);
    assert.equal(await source.answer(false), 1);
    await source.sync(["r012"]);
    const decisionId = (await source.notice())?.decision_id ?? "";
    assert.equal(await answerHeldDeletions(OWNER, { connectorInstanceId: source.id, decisionId, remove: true }, later()), 1);
    await source.sync(keys(13, 16));
    assert.equal(await source.notice(), undefined);
    await source.sync(["r011"], "lists");
    assert.deepEqual((await source.notice())?.held, [{ count: 1, peak: 20, stored: 10, stream: "lists" }]);
  },
  "owner removals, replacements and erasing an absent key change the high only by the live loss": async (source) => {
    await source.save(undefined, keys(1, 14));
    await source.sync(keys(1, 4));
    await deleteRecord(source.target, LIKES, "r001");
    await deleteRecord(source.target, LIKES, "r005");
    await source.ask(undefined, ["r006"]);
    const run = await source.start();
    await source.ask(run, ["r007", "r008"], LIKES, { replaced_by: ["r014"] });
    await source.end(run);
    await source.sync(["r009"]);
    assert.equal(await source.notice(), undefined);
    await source.sync(["r010"]);
    assert.deepEqual((await source.notice())?.held, [{ count: 1, peak: 10, stored: 5, stream: LIKES }]);
  },
  "turnover stays level, and two connections do not share a high": async (source) => {
    await source.save(undefined, keys(1, 20));
    for (let i = 1; i <= 40; i += 4) {
      await source.save(undefined, keys(i + 20, i + 23));
      await source.sync(keys(i, i + 3));
    }
    assert.deepEqual(await source.live(), keys(41, 60));
    const sibling = await new Source(source.backend).create();
    await sibling.save(undefined, keys(1, 6));
    await sibling.sync(keys(1, 5));
    assert.deepEqual(await sibling.live(), ["r006"]);
  },
  "a missing version counter holds removals without failing the sync": async (source) => {
    await source.save(undefined, keys(1, 10));
    await source.sql("DELETE FROM version_counter WHERE connector_instance_id = ?", [source.id]);
    await source.sync(["r001"]);
    assert.deepEqual((await source.notice())?.held, [{ count: 1, peak: null, stored: 10, stream: LIKES }]);
    assert.deepEqual(await source.live(), keys(1, 10));
  },
  "a paused source drops the expired total from the question and rejects the old answer": async (source) => {
    await source.save(undefined, keys(1, 10));
    await source.sync(keys(1, 5));
    await source.sync(["r006"]);
    const decisionId = (await source.notice())?.decision_id ?? "";
    await source.sql("UPDATE connector_deletion_peaks SET day = '2000-01-01' WHERE connector_instance_id = ?", [source.id]);
    assert.deepEqual((await source.notice())?.held, [{ count: 1, peak: null, stored: 5, stream: LIKES }]);
    assert.equal(await answerHeldDeletions(OWNER, { connectorInstanceId: source.id, decisionId, remove: true }, later()), 0);
  },
  "an expired high does not release a held request or invent a past count": async (source) => {
    await source.save(undefined, keys(1, 10));
    await source.sync(keys(1, 5));
    await source.sync(["r006"]);
    await source.sql("UPDATE connector_deletion_peaks SET day = '2000-01-01' WHERE connector_instance_id = ?", [source.id]);
    await source.sync([]);
    assert.deepEqual((await source.notice())?.held, [{ count: 1, peak: null, stored: 5, stream: LIKES }]);
    await source.save(undefined, ["r006"]);
    assert.equal(await source.notice(), undefined);
    assert.deepEqual(await source.live(), keys(6, 10));
  },
  "erasing an already approved record does not lower the high twice": async (source) => {
    await source.save(undefined, keys(1, 10));
    const run = await source.start();
    await source.ask(run, keys(1, 5));
    await source.end(run);
    await deleteRecord(source.target, LIKES, "r001");
    await source.sync(["r006"]);
    assert.deepEqual((await source.notice())?.held, [{ count: 1, peak: 10, stored: 5, stream: LIKES }]);
  },
  "only a new request samples a kind, and the next decision drops old days": async (source) => {
    const peaks = () => source.sql("SELECT stream, peak FROM connector_deletion_peaks WHERE connector_instance_id = ?", [source.id]);
    await source.save(undefined, keys(1, 10));
    await source.sync([]);
    assert.deepEqual(await peaks(), []);
    await source.sync(keys(1, 5));
    const age = "UPDATE connector_deletion_peaks SET day = ? WHERE connector_instance_id = ?";
    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    await source.sql(age, [day(29), source.id]);
    await source.sync(["r006"]);
    assert.equal(await source.answer(false), 1);
    await source.sql("DELETE FROM connector_deletion_peaks WHERE connector_instance_id = ? AND day = ?", [source.id, day(0)]);
    await source.sql(age, [day(30), source.id]);
    await source.sync(["r007"]);
    assert.equal(await source.notice(), undefined);
    assert.deepEqual((await peaks()).map((row) => Number(row.peak)), [5]);
    await deleteAllRecords(source.target, LIKES);
    assert.deepEqual(await peaks(), []);
  },
  "an empty answer from the source holds every kind of data": async (source) => {
    await source.save(undefined, keys(1, 30));
    await source.save(undefined, keys(1, 40), "lists");
    const runId = await source.start();
    await source.ask(runId, keys(1, 30));
    await source.ask(runId, keys(1, 2), "lists");
    await source.end(runId);
    assert.equal(await applyApprovedDeletions(TEST_SCOPE), 0);
    assert.deepEqual((await source.notice())?.held, [
      { count: 30, peak: 30, stored: 30, stream: LIKES },
      { count: 2, peak: 40, stored: 40, stream: "lists" },
    ]);
    assert.equal(await source.answer(true), 32);
    assert.deepEqual([(await source.live()).length, (await source.live("lists")).length], [0, 38]);
    assert.deepEqual(await source.states(), {});
  },
  "kept records stay, and the same request asks no second time": async (source) => {
    await source.save(undefined, keys(1, 20));
    await source.sync(keys(1, 15));
    assert.equal(await source.answer(false), 15);
    await source.sync(keys(1, 15));
    assert.equal(await source.notice(), undefined);
    assert.equal((await source.live()).length, 20);
    assert.deepEqual(await source.states(), { kept: 15 });
    const runId = await source.start();
    await source.save(runId, keys(1, 1));
    await source.end(runId);
    assert.deepEqual(await source.states(), { kept: 14 }, "the source has it again, so a later request is new");
  },
  "two decisions in the same millisecond cannot share an answer": async (source) => {
    await source.save(undefined, keys(1, 10));
    await source.sync(keys(1, 6));
    const shown = await source.notice();
    assert.ok(shown?.decided_at);
    await source.sync(["r007"]);
    await source.sql("UPDATE connector_requested_deletions SET decided_at = ? WHERE connector_instance_id = ?", [
      shown.decided_at, source.id,
    ]);
    const answer = { connectorInstanceId: source.id, remove: true, decisionId: shown.decision_id ?? "" };
    assert.equal(await answerHeldDeletions(OWNER, answer, later()), 0);
    assert.deepEqual(await source.states(), { held: 7 });
    assert.equal(await applyApprovedDeletions(TEST_SCOPE), 0);
    assert.equal(await source.answer(true), 7);
    assert.deepEqual(await source.live(), keys(8, 10));
  },
  "the same count and time with a different key is a different question": async (source) => {
    await source.save(undefined, keys(1, 10));
    await source.sync(keys(1, 6));
    const shown = await source.notice();
    assert.ok(shown?.decided_at);
    await source.save(undefined, ["r001"]);
    await source.sync(["r007"]);
    await source.sql("UPDATE connector_requested_deletions SET decided_at = ? WHERE connector_instance_id = ?", [
      shown.decided_at, source.id,
    ]);
    const answer = { connectorInstanceId: source.id, remove: false, decisionId: shown.decision_id ?? "" };
    assert.equal(await answerHeldDeletions(OWNER, answer, later()), 0);
    assert.equal(await source.answer(false), 6);
  },
  "another person can neither read nor answer the question": async (source) => {
    await source.save(undefined, keys(1, 20));
    await source.sync(keys(1, 15));
    const stranger = personScopeFromCheckedSubject("stranger", "owner_session");
    assert.equal((await readRequestedDeletionNotices(stranger, [source.id])).size, 0);
    assert.equal(await source.answer(true, stranger), 0);
    assert.equal((await source.live()).length, 20);
  },
  "failed, stopped and left-over syncs decide nothing; the next complete one does": async (source) => {
    await source.save(undefined, keys(1, 20));
    for (const [how, data] of [["failed", {}], ["cancelled", {}], ["completed", { recovery_only: true }]] as const) {
      const runId = await source.start();
      await source.ask(runId, keys(1, 2));
      await source.end(runId, how, data);
      assert.equal(await applyApprovedDeletions(TEST_SCOPE), 0, how);
      assert.deepEqual(await source.states(), { waiting: 2 }, "asked again, counted once");
    }
    await source.sync([]);
    assert.deepEqual(await source.live(), keys(3, 20));
  },
  "requests of failed syncs count together with those of the complete one": async (source) => {
    await source.save(undefined, keys(1, 20));
    const failed = await source.start();
    await source.ask(failed, keys(1, 8));
    await source.end(failed, "failed");
    await source.sync(keys(9, 11));
    assert.equal((await source.live()).length, 20);
    assert.equal((await source.notice())?.held[0]?.count, 11);
  },
  "what a sync that still runs has asked for stays waiting": async (source) => {
    await source.save(undefined, keys(1, 20));
    const running = await source.start();
    await source.ask(running, keys(1, 2));
    await source.sync(keys(3, 4));
    assert.deepEqual(await source.live(), [...keys(1, 2), ...keys(5, 20)]);
    await source.end(running);
    await applyApprovedDeletions(TEST_SCOPE);
    assert.deepEqual(await source.live(), keys(5, 20));
  },
  "a record sent again after its deletion in one sync stays": async (source) => {
    await source.save(undefined, keys(1, 3));
    const runId = await source.start();
    await source.ask(runId, keys(1, 2));
    await source.save(runId, ["r001"]);
    await source.save(runId, ["r002"], LIKES, "changed");
    await source.end(runId);
    assert.equal(await applyApprovedDeletions(TEST_SCOPE), 0);
    assert.deepEqual(await source.live(), keys(1, 3));
    assert.deepEqual(await source.states(), {});
  },
  "a later record, also an identical one, ends a held and an approved request": async (source) => {
    await source.save(undefined, keys(1, 20));
    await source.sync(keys(1, 15));
    const runId = await source.start();
    await source.save(runId, keys(1, 1));
    assert.deepEqual(await source.states(), { held: 14 });
    await source.end(runId);
    await answerHeldDeletions(
      OWNER,
      { connectorInstanceId: source.id, remove: true, decisionId: (await source.notice())?.decision_id ?? "" },
      new Date().toISOString()
    );
    await source.save(undefined, keys(2, 2));
    assert.equal(await applyApprovedDeletions(TEST_SCOPE), 13);
    assert.deepEqual(await source.live(), [...keys(1, 2), ...keys(16, 20)]);
  },
  "approved deletions that are not carried out yet are not lost, nor counted as stored": async (source) => {
    await source.save(undefined, keys(1, 20));
    const first = await source.start();
    await source.ask(first, keys(1, 10));
    await source.end(first);
    const second = await source.start();
    await source.ask(second, keys(11, 16));
    await source.end(second);
    assert.deepEqual(await source.states(), { approved: 10, held: 6 });
    assert.equal(await applyApprovedDeletions(TEST_SCOPE), 10);
    assert.deepEqual(await source.live(), keys(11, 20));
  },
  "the owner's own deletion, one outside a sync and a rename apply at once": async (source) => {
    await source.save(undefined, keys(1, 10));
    await deleteRecord(source.target, LIKES, "r001");
    await source.ask(undefined, keys(2, 2));
    const runId = await source.start();
    await source.save(runId, ["r900"]);
    await source.ask(runId, keys(3, 3), LIKES, { replaced_by: ["r900"] });
    assert.deepEqual(await source.live(), [...keys(4, 10), "r900"]);
    assert.deepEqual(await source.states(), {});
    await source.end(runId);
  },
  "a held record that the owner deletes leaves the question": async (source) => {
    await source.save(undefined, keys(1, 20));
    await source.sync(keys(1, 15));
    await deleteRecord(source.target, LIKES, "r001");
    assert.deepEqual((await source.notice())?.held, [{ count: 14, peak: 19, stored: 19, stream: LIKES }]);
  },
  "each computer decides about its own requests, also while another one still syncs": async (source) => {
    await source.save(undefined, keys(1, 40));
    const start = async (deviceId: string): Promise<string> => {
      const runId = `run_deletions_${++count}`;
      const run = { connectorInstanceId: source.id, deviceId, runId, sourceInstanceId: `src_${deviceId}` };
      await issueCollectionRunSequence(run);
      return runId;
    };
    const ask = async (deviceId: string, ids: readonly string[], askedAt = new Date()): Promise<void> => {
      for (const recordKey of ids) {
        const device = { deviceId, sourceInstanceId: `src_${deviceId}` };
        const request = { connectorInstanceId: source.id, device, emittedAt: later(), recordKey, runId: null, stream: LIKES };
        if (source.backend === "sqlite") {
          askDeletionSqlite(SYSTEM, request, askedAt.toISOString());
        } else {
          await withPostgresTransaction((client) => askDeletionPostgres(SYSTEM, client, request, askedAt.toISOString()));
        }
      }
    };
    const end = async (runId: string): Promise<void> => {
      await source.event(runId, "run.completed", {}, "local_device");
      await applyApprovedDeletions(TEST_SCOPE);
    };
    await start("a");
    await ask("a", keys(1, 1));
    const second = await start("a");
    await ask("a", keys(2, 10));
    const other = await start("b");
    await ask("a", keys(11, 15));
    await ask("b", keys(31, 32));
    await end(other);
    assert.deepEqual(await source.live(), [...keys(1, 30), ...keys(33, 40)], "only what computer b asked for");
    assert.deepEqual(await source.states(), { waiting: 15 });
    await ask("a", keys(16, 25));
    await end(second);
    assert.deepEqual(await source.states(), { held: 25 }, "with what its stopped sync had asked for");
    await source.answer(false);
    // Computer a is set up again as c. What it had asked for before neither counts for c nor waits for ever.
    await start("a");
    await ask("a", keys(26, 30));
    await ask("a", keys(33, 40));
    const first = await start("c");
    await end(first);
    assert.deepEqual(await source.states(), { kept: 25, waiting: 13 });
    await ask("a", keys(26, 30), new Date(Date.now() - 25 * 60 * 60 * 1000));
    await end(await start("c"));
    assert.deepEqual(await source.states(), { kept: 25, waiting: 8 });
    assert.equal(await source.notice().then((notice) => notice?.held.length), 0, "no question for c");
  },
  "a sync of named records decides only about its own requests": async (source) => {
    await source.save(undefined, keys(1, 20));
    const stopped = await source.start();
    await source.ask(stopped, keys(1, 2));
    await source.end(stopped, "cancelled");
    const named = await source.start();
    await source.ask(named, keys(3, 3));
    await source.end(named, "completed", { named_records_only: true });
    assert.equal(await applyApprovedDeletions(TEST_SCOPE), 1);
    assert.deepEqual(await source.live(), [...keys(1, 2), ...keys(4, 20)]);
    assert.deepEqual(await source.states(), { waiting: 2 });
  },
  "clearing a kind of data ends its requests, so records sent again stay": async (source) => {
    await source.save(undefined, keys(1, 20));
    await source.save(undefined, keys(1, 20), "lists");
    await source.sync(keys(1, 15));
    const stopped = await source.start();
    await source.ask(stopped, keys(16, 17));
    await source.ask(stopped, keys(1, 1), "lists");
    await source.end(stopped, "failed");
    await deleteAllRecords(source.target, LIKES);
    assert.deepEqual(await source.states(), { waiting: 1 }, "the other kind keeps its request");
    const again = await source.start();
    await source.save(again, keys(1, 20));
    await source.end(again);
    await applyApprovedDeletions(TEST_SCOPE);
    assert.deepEqual(await source.live(), keys(1, 20));
  },
  "clearing everything of a connector ends the requests too": async (source) => {
    await source.save(undefined, keys(1, 20));
    await source.sync(keys(1, 15));
    await deleteAllRecordsForConnector(CONNECTOR);
    assert.deepEqual(await source.states(), {});
  },
  // Last: it gives the shared connector a manifest.
  "after an update that installed without the person, more than half is still held": async (source) => {
    const manifest = (version: string, properties: Row) => ({
      connector_id: CONNECTOR,
      connector_key: CONNECTOR,
      source: { id: "https://registry.pdpp.dev/sources/likes-source" },
      display_name: "Likes",
      protocol_version: "0.1.0",
      streams: [{ name: LIKES, primary_key: ["id"], schema: { properties, required: ["id"], type: "object" }, semantics: "mutable_state" }],
      version,
    });
    const before = manifest("1.0.0", { id: { type: "string" }, text: { type: "string" } });
    const after = manifest("1.1.0", { id: { type: "string" }, text: { type: "string" }, url: { type: "string" } });
    await source.save(undefined, keys(1, 20));
    assert.deepEqual(classifyUpdate(before, after), { action: "auto" });
    // The publication an unattended update performs.
    await publishConnectorActivation({ connectorId: CONNECTOR, manifest: after } as unknown as Parameters<typeof publishConnectorActivation>[0]);
    const runId = await source.start();
    // A delete of a declared kind carries its key fields, as a connector sends it.
    for (const id of keys(1, 15)) await source.ask(runId, [id], LIKES, { data: { id } });
    await source.end(runId);
    await applyApprovedDeletions(TEST_SCOPE);
    assert.deepEqual(await source.live(), keys(1, 20));
    assert.deepEqual((await source.notice())?.held, [{ count: 15, peak: 20, stored: 20, stream: LIKES }]);
  },
};

for (const [name, run] of Object.entries(CASES)) {
  test(`SQLite: ${name}`, async () => {
    initDb(":memory:");
    try {
      await run(await new Source("sqlite").create());
    } finally {
      closeDb();
    }
  });
}

// Observe a real lock wait, or return null if the other transaction already finished.
async function blockedBy(pid: number, operation: Promise<unknown>): Promise<number | null> {
  let done = false;
  void operation.then(() => { done = true; }, () => { done = true; });
  for (let attempt = 0; attempt < 500 && !done; attempt++) {
    const { rows } = await postgresQuery<{ pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))",
      [pid]
    );
    if (rows[0]) return rows[0].pid;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return null;
}

test("PostgreSQL: the same cases", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async (t) => {
  await withTemporaryPostgresDatabase({ closeConnections: closePostgresStorage, connectionString: POSTGRES_URL ?? "", databaseName: `pdpp_test_requested_deletions_${process.pid}` }, async (databaseUrl) => {
    await initPostgresStorage({ backend: "postgres", databaseUrl });
    try {
      for (const seeded of [false, true]) {
        await t.test(`a batch cannot commit between the count and decision (seeded: ${seeded})`, async () => {
          const source = await new Source("postgres").create();
          await source.save(undefined, keys(1, 100));
          const runId = await source.start();
          await source.ask(runId, keys(1, 50));
          // An upgraded database can have no trigger deltas yet, even with a seed.
          await source.sql("DELETE FROM record_live_counts WHERE connector_instance_id = ?", [source.id]);
          if (seeded) {
            await source.sql("INSERT INTO record_live_count_offsets VALUES (?, ?, 100)", [source.id, LIKES]);
            await source.sql("INSERT INTO record_live_count_seeds (connector_instance_id, seeded_at) VALUES (?, ?)", [source.id, later()]);
          }
          const { importing, blocked } = await withPostgresTransaction(async (client) => {
            const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
            await settleDeletionsPostgres(SYSTEM, client, { connectorInstanceId: source.id, runId, namedRecordsOnly: false, onDevice: false });
            const importing = source.save(undefined, keys(101, 200));
            const blocked = await blockedBy(rows[0].pid, importing);
            return { importing, blocked };
          });
          await importing;
          assert.equal(await applyApprovedDeletions(TEST_SCOPE), 50);
          assert.ok(blocked, "the batch committed while the decision was still open");
          assert.equal((await source.live()).length, 150);
          await source.sync(keys(51, 126));
          assert.deepEqual((await source.notice())?.held, [{ count: 76, peak: 150, stored: 150, stream: LIKES }]);
        });
      }
      await t.test("a decision waiting for an import sees the committed total", async () => {
        const source = await new Source("postgres").create();
        await source.save(undefined, keys(1, 100));
        const run = await source.start();
        await source.ask(run, keys(1, 50));
        const { deciding, blocked } = await withPostgresTransaction(async (client) => {
          const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
          await client.query(
            `INSERT INTO records (connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at)
             SELECT $1, $2, $3, 'r'||n, 'r'||n, '{}', $4 FROM generate_series(101,200) AS n`,
            [CONNECTOR, source.id, LIKES, later()]
          );
          const deciding = source.end(run);
          const blocked = await blockedBy(rows[0].pid, deciding);
          return { deciding, blocked };
        });
        await deciding;
        assert.equal(await applyApprovedDeletions(TEST_SCOPE), 50);
        await source.sync(keys(51, 125));
        assert.deepEqual((await source.notice())?.held, [{ count: 75, peak: 200, stored: 150, stream: LIKES }]);
        assert.ok(blocked);
      });
      await t.test("answer and source purge take requests before their history", async () => {
        const source = await new Source("postgres").create();
        await source.save(undefined, keys(1, 10));
        await source.sync(keys(1, 6));
        const decisionId = (await source.notice())?.decision_id ?? "";
        // Pause the real answer after it locks its requests. Release it once the purge queues behind it.
        const { answering, purging } = await withPostgresTransaction(async (gate) => {
          const { rows } = await gate.query("SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(hashtextextended($1, 0))", [`deletion-peaks:${source.id}`]);
          const answering = answerHeldDeletions(OWNER, { connectorInstanceId: source.id, decisionId, remove: true }, later());
          const pid = await blockedBy(rows[0].pid, answering);
          assert.ok(pid);
          const purging = withPostgresTransaction((client) => deleteConnectionRecordRowsPostgres(client, source.id));
          assert.ok(await blockedBy(pid, purging));
          return { answering, purging };
        });
        assert.deepEqual(await Promise.all([answering, purging]), [6, 10]);
        assert.deepEqual(await source.live(), []);
        assert.deepEqual(await source.states(), {});
      });
      await t.test("a run that fails after the count waits for the next decision", async () => {
        const source = await new Source("postgres").create();
        await source.save(undefined, keys(1, 10));
        const first = await source.start();
        const other = await source.start();
        await source.ask(first, ["r001"]);
        await source.ask(other, keys(2, 10));
        let failed = false;
        await withPostgresTransaction(async (client) => {
          await settleDeletionsPostgres(SYSTEM, {
            async query(sql, params) {
              // Use another transaction at the boundary between counting and applying the decision.
              if (!failed && /UPDATE connector_requested_deletions/iu.test(sql)) {
                await source.sql("UPDATE run_history SET status = 'failed' WHERE run_id = ?", [other]);
                failed = true;
              }
              return client.query(sql, params);
            },
          }, { connectorInstanceId: source.id, namedRecordsOnly: false, onDevice: false, runId: first });
        });
        assert.ok(failed);
        assert.deepEqual(await source.states(), { approved: 1, waiting: 9 });
        assert.equal(await applyApprovedDeletions(TEST_SCOPE), 1);
        await source.sync([]);
        assert.deepEqual(await source.states(), { held: 9 });
        assert.deepEqual(await source.live(), keys(2, 10));
      });
      for (const [name, run] of Object.entries(CASES)) {
        await t.test(name, async () => run(await new Source("postgres").create()));
      }
    } finally {
      await closePostgresStorage();
    }
  });
});
