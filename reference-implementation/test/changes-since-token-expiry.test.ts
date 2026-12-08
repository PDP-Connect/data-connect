// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A `changes_since` token is a claim "I hold every change up to version V". The
 * server either answers it exactly or refuses it with 410 `cursor_expired`, and
 * the client re-syncs from `beginning`, which is always accepted. A stale token
 * must never get a silently incomplete delta. Three removal paths make a token
 * stale:
 *
 *  - Bulk reset reissues versions from 1. Tokens carry the connection's
 *    `record_reset_generation` (the epoch); a mismatch is 410.
 *  - Pruning (PDPP_CHANGE_HISTORY_LIMIT) removes history below the horizon. It
 *    keeps each key's newest row at or below the horizon and records the horizon
 *    as the stream's `changes_floor`; a token below it is 410. MIN(version)
 *    cannot say so (a cold key's anchor pins it near 1).
 *  - Compaction (PostgreSQL, scripts/compact-record-history.ts) raises the floor
 *    to the newest version that superseded a row it removed.
 *
 * Both backends run the same scenarios (the page-cursor one is SQLite only: the
 * PostgreSQL changes feed is unpaged). A request reads from one snapshot, so a
 * prune committed mid-read cannot drop a tombstone.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

// biome-ignore lint/correctness/noUnresolvedImports: Biome cannot resolve this installed package export; Node and TypeScript resolve it.
import pg from "pg";
import { fileURLToPath } from "node:url";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import * as postgresRecordsModule from "../server/postgres-records.ts";
import { deleteAllRecords, ingestRecord, queryRecords } from "../server/records.ts";
import { defaultOwnerScope } from "./helpers/people/default-owner-scope.ts";
import { applyCompaction, type CompactionPolicy, planCompaction } from "../scripts/compact-record-history.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OWNER_SUBJECT_ID = "owner_local";
const NOW = "2026-07-17T00:00:00.000Z";
const POSTGRES_URL = configuredPostgresTestUrl;

const MANIFEST = JSON.parse(readFileSync(join(__dirname, "..", "fixtures", "seed-manifests", "spotify.json"), "utf8"));
const CONNECTOR_KEY_RAW = canonicalConnectorKey(MANIFEST.connector_id);
assert.ok(CONNECTOR_KEY_RAW, "fixture: spotify.json must declare a canonicalizable connector_id");
const CONNECTOR_KEY: string = CONNECTOR_KEY_RAW;
const STREAM = MANIFEST.streams[0].name;
const OTHER_STREAM = MANIFEST.streams[1].name;

interface ListPage {
  data: Array<{ deleted?: boolean; id: string }>;
  has_more: boolean;
  next_changes_since?: string;
  next_cursor?: string;
}

interface Backend {
  /** A token in the format this backend issued before the epoch existed. */
  legacyToken(version: number): string;
  list(params: Record<string, unknown>, fields?: string[]): Promise<ListPage>;
  paged: boolean;
  put(key: string, popularity?: number, name?: string): Promise<void>;
  remove(key: string): Promise<void>;
  reset(stream?: string): Promise<void>;
  /** Roll the stream back to `version` without a new reset generation, as restoring an older backup does. */
  restoreTo(version: number): Promise<void>;
  teardown(): Promise<void>;
}

function storageTarget(instanceId: string) {
  return { connector_id: CONNECTOR_KEY, connector_instance_id: instanceId };
}

function makeBackend(instanceId: string, kind: "sqlite" | "postgres", teardown: () => Promise<void>): Backend {
  const target = storageTarget(instanceId);
  return {
    legacyToken: (version) =>
      kind === "sqlite"
        ? Buffer.from(JSON.stringify({ kind: "changes_since", version })).toString("base64")
        : Buffer.from(JSON.stringify({ v: version })).toString("base64url"),
    list: async (params, fields) => {
      const grant = { streams: [fields ? { fields, name: STREAM } : { name: STREAM }] };
      const page = await queryRecords(target, STREAM, grant, params, MANIFEST);
      return page as unknown as ListPage;
    },
    paged: kind === "sqlite",
    put: (key, popularity, name) =>
      ingestRecord(target, {
        data: {
          id: key,
          ...(popularity === undefined ? {} : { popularity }),
          ...(name === undefined ? {} : { name }),
        },
        emitted_at: NOW,
        key,
        stream: STREAM,
      }) as unknown as Promise<void>,
    remove: (key) =>
      ingestRecord(target, {
        data: { id: key },
        emitted_at: NOW,
        key,
        op: "delete",
        stream: STREAM,
      }) as unknown as Promise<void>,
    reset: async (stream = STREAM) => {
      await deleteAllRecords(defaultOwnerScope, target, stream);
    },
    restoreTo: async (version) => {
      const args = [instanceId, STREAM, version];
      if (kind === "sqlite") {
        getDb()
          .prepare("DELETE FROM record_changes WHERE connector_instance_id = ? AND stream = ? AND version > ?")
          .run(...args);
        getDb()
          .prepare("UPDATE version_counter SET max_version = ? WHERE connector_instance_id = ? AND stream = ?")
          .run(version, instanceId, STREAM);
        return;
      }
      await postgresQuery(
        "DELETE FROM record_changes WHERE connector_instance_id = $1 AND stream = $2 AND version > $3",
        args
      );
      await postgresQuery(
        "UPDATE version_counter SET max_version = $3 WHERE connector_instance_id = $1 AND stream = $2",
        args
      );
    },
    teardown,
  };
}

/** Register the connector and one connection on the open SQLite database. */
function seedSqliteInstance(instanceId: string): void {
  getDb()
    .prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)")
    .run(CONNECTOR_KEY, JSON.stringify(MANIFEST), NOW);
  getDb()
    .prepare(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       )
       VALUES(?, ?, ?, 'Spotify source', 'active', 'account', ?, '{}', ?, ?, NULL)`
    )
    .run(instanceId, OWNER_SUBJECT_ID, CONNECTOR_KEY, instanceId, NOW, NOW);
}

async function sqliteBackend(instanceId: string): Promise<Backend> {
  initDb();
  seedSqliteInstance(instanceId);
  return makeBackend(instanceId, "sqlite", async () => closeDb());
}

async function postgresBackend(instanceId: string): Promise<Backend> {
  assert.ok(POSTGRES_URL, "PDPP_TEST_POSTGRES_URL is required for this test");
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  await postgresQuery("DELETE FROM connector_instances WHERE connector_instance_id = $1", [instanceId]);
  await postgresQuery(
    `INSERT INTO connectors(connector_id, manifest, created_at) VALUES($1, $2::jsonb, $3)
       ON CONFLICT (connector_id) DO NOTHING`,
    [CONNECTOR_KEY, JSON.stringify(MANIFEST), NOW]
  );
  await postgresQuery(
    `INSERT INTO connector_instances(
       connector_instance_id, owner_subject_id, connector_id, display_name, status,
       source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
     ) VALUES($1, $2, $3, 'Spotify source', 'active', 'account', $1, '{}'::jsonb, $4, $4, NULL)`,
    [instanceId, OWNER_SUBJECT_ID, CONNECTOR_KEY, NOW]
  );
  return makeBackend(instanceId, "postgres", async () => {
    await deleteAllRecords(defaultOwnerScope, storageTarget(instanceId), STREAM);
    await deleteAllRecords(defaultOwnerScope, storageTarget(instanceId), OTHER_STREAM);
    await postgresQuery("DELETE FROM connector_instances WHERE connector_instance_id = $1", [instanceId]);
    await postgresQuery("DELETE FROM connectors WHERE connector_id = $1", [CONNECTOR_KEY]);
    await closePostgresStorage();
  });
}

function ids(page: ListPage): string[] {
  return page.data.map((record) => record.id).sort();
}
function defineScenarios(label: string, open: (instanceId: string) => Promise<Backend>, skip: string | false) {
  const scenario = (
    name: string,
    run: (backend: Backend) => Promise<void>,
    options: { historyLimit?: number; needsPaging?: boolean } = {}
  ) => {
    const instanceId = `cin_cs_epoch_${label}_${name.replace(/\W+/g, "_").slice(0, 40)}`;
    test(`${label}: ${name}`, {
      skip: skip || (options.needsPaging && label !== "sqlite" ? "PostgreSQL changes feed is unpaged" : false),
    }, async () => {
      const priorLimit = process.env.PDPP_CHANGE_HISTORY_LIMIT;
      if (options.historyLimit !== undefined) {
        process.env.PDPP_CHANGE_HISTORY_LIMIT = String(options.historyLimit);
      }
      const backend = await open(instanceId);
      try {
        await run(backend);
      } finally {
        await backend.teardown();
        if (priorLimit === undefined) {
          delete process.env.PDPP_CHANGE_HISTORY_LIMIT;
        } else {
          process.env.PDPP_CHANGE_HISTORY_LIMIT = priorLimit;
        }
      }
    });
  };

  async function syncTwoThenResetAndReingestOne(backend: Backend) {
    await backend.put("old1");
    await backend.put("old2");
    const bootstrap = await backend.list({ changes_since: "beginning" });
    assert.deepEqual(ids(bootstrap), ["old1", "old2"]);
    assert.ok(bootstrap.next_changes_since);
    await backend.reset();
    await backend.put("new1");
    return bootstrap.next_changes_since;
  }

  scenario("a token minted before a bulk reset is rejected with cursor_expired", async (backend) => {
    const oldToken = await syncTwoThenResetAndReingestOne(backend);
    await assert.rejects(backend.list({ changes_since: oldToken }), { code: "cursor_expired" });
  });

  scenario("beginning after a reset returns the new records and a usable token", async (backend) => {
    await syncTwoThenResetAndReingestOne(backend);
    const full = await backend.list({ changes_since: "beginning" });
    assert.deepEqual(ids(full), ["new1"]);
    assert.ok(full.next_changes_since);
    await backend.put("new2");
    const delta = await backend.list({ changes_since: full.next_changes_since });
    assert.deepEqual(ids(delta), ["new2"], "a token issued after the reset is accepted and delivers only newer writes");
  });

  scenario("a token without an epoch still works when no reset has happened", async (backend) => {
    await backend.put("a");
    await backend.put("b");
    await backend.put("c");
    const delta = await backend.list({ changes_since: backend.legacyToken(2) });
    assert.deepEqual(ids(delta), ["c"]);
    assert.ok(delta.next_changes_since, "the response upgrades the caller to an epoch-bound token");
  });

  scenario("a token without an epoch is rejected once a reset has happened", async (backend) => {
    await backend.put("a");
    await backend.put("b");
    await backend.reset();
    await backend.put("c");
    await backend.put("d");
    await assert.rejects(backend.list({ changes_since: backend.legacyToken(2) }), { code: "cursor_expired" });
  });


  scenario("a token ahead of a same-generation restore is rejected with cursor_expired", async (backend) => {
    await backend.put("a");
    await backend.put("b");
    await backend.put("c");
    const synced = await backend.list({ changes_since: "beginning" });
    assert.deepEqual(ids(synced), ["a", "b", "c"]);
    assert.ok(synced.next_changes_since);
    await backend.restoreTo(2);
    await assert.rejects(backend.list({ changes_since: synced.next_changes_since }), { code: "cursor_expired" });
    const resync = await backend.list({ changes_since: "beginning" });
    assert.deepEqual(ids(resync), ["a", "b"], "beginning returns exactly the restored records");
    assert.ok(resync.next_changes_since, "beginning still recovers after the restore");
    await backend.put("d");
    const delta = await backend.list({ changes_since: resync.next_changes_since });
    assert.deepEqual(ids(delta), ["d"], "the recovered token delivers only writes after the restore");
  });

  scenario(
    "a changes page cursor whose snapshot is ahead of a same-generation restore is rejected",
    async (backend) => {
      await backend.put("a");
      await backend.put("b");
      await backend.put("c");
      const first = await backend.list({ changes_since: "beginning", limit: 1 });
      assert.equal(first.has_more, true);
      assert.ok(first.next_cursor);
      await backend.restoreTo(2);
      await assert.rejects(backend.list({ cursor: first.next_cursor, limit: 1 }), { code: "cursor_expired" });
    },
    { needsPaging: true }
  );

  scenario(
    "a changes page cursor that spans a reset is rejected",
    async (backend) => {
      await backend.put("a");
      await backend.put("b");
      await backend.put("c");
      const first = await backend.list({ changes_since: "beginning", limit: 1 });
      assert.equal(first.has_more, true);
      assert.ok(first.next_cursor);
      const sameSession = await backend.list({ cursor: first.next_cursor, limit: 1 });
      assert.equal(sameSession.data.length, 1, "the cursor works before the reset");
      await backend.reset();
      await backend.put("d");
      await backend.put("e");
      await backend.put("f");
      await assert.rejects(backend.list({ cursor: first.next_cursor, limit: 1 }), { code: "cursor_expired" });
    },
    { needsPaging: true }
  );

  // Versions: cold=1, victim=2, hot=3..5 (hot's older rows are pruned), victim
  // deleted=6. Victim's version-2 row is then pruned, so a watermark-2 cursor
  // cannot tell the tombstone is a deletion of a record the consumer holds.
  scenario(
    "a token whose predecessor snapshots were pruned is rejected instead of dropping a tombstone",
    async (backend) => {
      await backend.put("cold");
      await backend.put("victim");
      const synced = await backend.list({ changes_since: "beginning" });
      assert.deepEqual(ids(synced), ["cold", "victim"]);
      assert.ok(synced.next_changes_since);
      await backend.put("hot", 1);
      await backend.put("hot", 2);
      await backend.put("hot", 3);
      await backend.remove("victim");
      await assert.rejects(backend.list({ changes_since: synced.next_changes_since }), { code: "cursor_expired" });
      const fresh = await backend.list({ changes_since: "beginning" });
      assert.deepEqual(ids(fresh), ["cold", "hot"], "a full re-sync sees the post-delete state");
    },
    { historyLimit: 2 }
  );

  // Versions: cold=1, hot=2..4 (pruning advances the floor to 4), victim=5,
  // token at 5, victim deleted=6. The token is newer than every pruned row.
  scenario(
    "a token newer than the pruned range still receives the tombstone",
    async (backend) => {
      await backend.put("cold");
      await backend.put("hot", 1);
      await backend.put("hot", 2);
      await backend.put("hot", 3);
      await backend.put("victim");
      const synced = await backend.list({ changes_since: "beginning" });
      assert.deepEqual(ids(synced), ["cold", "hot", "victim"]);
      assert.ok(synced.next_changes_since);
      await backend.remove("victim");
      const delta = await backend.list({ changes_since: synced.next_changes_since });
      assert.deepEqual(
        delta.data.map((record) => [record.id, record.deleted === true]),
        [["victim", true]]
      );
    },
    { historyLimit: 2 }
  );

  // Versions: cold=1, victim=2, hot=3..5, sync at 5, victim deleted=6. The
  // delete would prune victim's version-2 snapshot, its predecessor at
  // watermark 5, if pruning kept only current anchors. Each key's newest row at
  // or below the horizon is kept, so the tombstone must be emitted.
  scenario(
    "a fresh token taken just before a delete receives the tombstone",
    async (backend) => {
      await backend.put("cold");
      await backend.put("victim");
      await backend.put("hot", 1);
      await backend.put("hot", 2);
      await backend.put("hot", 3);
      const synced = await backend.list({ changes_since: "beginning" });
      assert.deepEqual(ids(synced), ["cold", "hot", "victim"]);
      assert.ok(synced.next_changes_since);
      await backend.remove("victim");
      const delta = await backend.list({ changes_since: synced.next_changes_since });
      assert.deepEqual(
        delta.data.map((record) => [record.id, record.deleted === true]),
        [["victim", true]]
      );
    },
    { historyLimit: 2 }
  );


  // One key, limit 1: A@1, A@2, A@3 prunes A@1, so MIN(version) is 2 and the
  // old minimum check rejected `beginning` (0 < MIN - 1). The recovery request
  // after a 410 must itself always work.
  scenario(
    "beginning still works after pruning raised the minimum retained version",
    async (backend) => {
      await backend.put("a", 1);
      await backend.put("a", 2);
      await backend.put("a", 3);
      const full = await backend.list({ changes_since: "beginning" });
      assert.deepEqual(ids(full), ["a"]);
      assert.ok(full.next_changes_since);
      await backend.put("a", 4);
      const delta = await backend.list({ changes_since: full.next_changes_since });
      assert.deepEqual(ids(delta), ["a"]);
    },
    { historyLimit: 1 }
  );

  // Versions: a=1, b=2, c=3, session starts at 3 (one record per page), then b
  // changes at 4 and hot churns to 6. Pruning supersedes b's version-2 row, so
  // the session's snapshot at 3 is gone. A continued page must be snapshot
  // exact or 410; silently omitting b is not acceptable.
  scenario(
    "a beginning session whose snapshot is pruned between pages never omits a record silently",
    async (backend) => {
      await backend.put("a", 1);
      await backend.put("b", 1);
      await backend.put("c", 1);
      const first = await backend.list({ changes_since: "beginning", limit: 1 });
      assert.equal(first.has_more, true);
      assert.ok(first.next_cursor);
      await backend.put("b", 2);
      await backend.put("hot", 1);
      await backend.put("hot", 2);
      const seen = new Set(ids(first));
      let cursor: string | undefined = first.next_cursor;
      let expired = false;
      while (cursor) {
        try {
          const page = await backend.list({ cursor, limit: 1 });
          for (const id of ids(page)) {
            seen.add(id);
          }
          cursor = page.has_more ? page.next_cursor : undefined;
        } catch (error) {
          assert.equal((error as { code?: string }).code, "cursor_expired");
          expired = true;
          cursor = undefined;
        }
      }
      assert.ok(expired || ["a", "b", "c"].every((id) => seen.has(id)), `silent omission: saw ${[...seen].join()}`);
    },
    { historyLimit: 2, needsPaging: true }
  );

  // Versions: cold=1, hot=2..4 (limit 2, so the horizon H is 2). A token at H
  // keeps every predecessor it needs and must work; a token at H-1 does not.
  scenario(
    "a token exactly at the retention horizon works and one below it expires",
    async (backend) => {
      await backend.put("cold");
      await backend.put("hot", 1);
      await backend.put("hot", 2);
      await backend.put("hot", 3);
      const atHorizon = await backend.list({ changes_since: backend.legacyToken(2) });
      assert.deepEqual(ids(atHorizon), ["hot"]);
      await assert.rejects(backend.list({ changes_since: backend.legacyToken(1) }), { code: "cursor_expired" });
    },
    { historyLimit: 2 }
  );

  scenario(
    "a bulk reset clears the pruned-history floor",
    async (backend) => {
      for (const key of ["a", "b", "c", "d"]) {
        await backend.put(key, 1);
        await backend.put(key, 2);
      }
      await backend.reset();
      await backend.put("e");
      await backend.put("f");
      await backend.put("g");
      const synced = await backend.list({ changes_since: "beginning" });
      assert.ok(synced.next_changes_since);
      await backend.put("h");
      const delta = await backend.list({ changes_since: synced.next_changes_since });
      assert.deepEqual(ids(delta), ["h"]);
    },
    { historyLimit: 2 }
  );
}

defineScenarios("sqlite", sqliteBackend, false);
defineScenarios("postgres", postgresBackend, POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is not set");

function withRetentionLimit<T>(limit: string | undefined, run: () => Promise<T>): Promise<T> {
  const prior = process.env.PDPP_CHANGE_HISTORY_LIMIT;
  if (limit === undefined) {
    delete process.env.PDPP_CHANGE_HISTORY_LIMIT;
  } else {
    process.env.PDPP_CHANGE_HISTORY_LIMIT = limit;
  }
  return run().finally(() => {
    if (prior === undefined) {
      delete process.env.PDPP_CHANGE_HISTORY_LIMIT;
    } else {
      process.env.PDPP_CHANGE_HISTORY_LIMIT = prior;
    }
  });
}

// A database created before `changes_floor` existed may already have pruned or
// compacted history, which the floor cannot tell. The upgrade seeds every
// stream's floor at its head, whatever the retention setting: older tokens
// expire once, a token at the head and `beginning` keep working.
test("sqlite: adding changes_floor seeds it at the head, so older tokens expire once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-floor-upgrade-"));
  const path = join(dir, "ri.sqlite");
  const instanceId = "cin_cs_epoch_sqlite_floor_upgrade";
  try {
    await withRetentionLimit(undefined, async () => {
      initDb(path);
      seedSqliteInstance(instanceId);
      const backend = makeBackend(instanceId, "sqlite", async () => undefined);
      await backend.put("a");
      await backend.put("b");
      await backend.put("c");
      getDb().exec("ALTER TABLE version_counter DROP COLUMN changes_floor");
      closeDb();

      initDb(path);
      const row = getDb().prepare("SELECT max_version, changes_floor FROM version_counter").get() as {
        changes_floor: number;
        max_version: number;
      };
      assert.deepEqual({ ...row }, { changes_floor: 3, max_version: 3 });
      await assert.rejects(backend.list({ changes_since: backend.legacyToken(2) }), { code: "cursor_expired" });
      assert.deepEqual(ids(await backend.list({ changes_since: backend.legacyToken(3) })), []);
      assert.deepEqual(ids(await backend.list({ changes_since: "beginning" })), ["a", "b", "c"]);
    });
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

// A pre-instance-namespace SQLite database rebuilds version_counter from scratch
// (copying only max_version). The rebuilt counter must still get a seeded floor.
test("sqlite: a legacy counter-table rebuild still seeds changes_floor at the head", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-floor-legacy-"));
  const path = join(dir, "ri.sqlite");
  try {
    initDb(path);
    getDb().exec(`
      DROP TABLE version_counter;
      CREATE TABLE version_counter (
        connector_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        max_version INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(connector_id, stream)
      );
      INSERT INTO version_counter(connector_id, stream, max_version) VALUES ('spotify', 'top_artists', 7);
    `);
    closeDb();

    initDb(path);
    const row = getDb().prepare("SELECT max_version, changes_floor FROM version_counter").get() as {
      changes_floor: number;
      max_version: number;
    };
    assert.deepEqual({ ...row }, { changes_floor: 7, max_version: 7 });
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("postgres: adding changes_floor seeds it at the head", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is not set",
}, async () => {
  const instanceId = "cin_cs_epoch_postgres_floor_upgrade";
  const backend = await postgresBackend(instanceId);
  try {
    await backend.put("a");
    await backend.put("b");
    await backend.put("c");
    // The test-database guard refuses to re-admit a database holding records,
    // so empty the record tables and keep the version counter under test.
    await postgresQuery("DELETE FROM record_changes WHERE connector_instance_id = $1", [instanceId]);
    await postgresQuery("DELETE FROM records WHERE connector_instance_id = $1", [instanceId]);
    await postgresQuery("ALTER TABLE version_counter DROP COLUMN changes_floor");
    await closePostgresStorage();

    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL as string });
    const { rows } = await postgresQuery(
      "SELECT max_version::int AS max_version, changes_floor::int AS changes_floor FROM version_counter WHERE connector_instance_id = $1",
      [instanceId]
    );
    assert.deepEqual(rows, [{ changes_floor: 3, max_version: 3 }]);
  } finally {
    await backend.teardown();
  }
});

// Versions: cold=1, victim=2, victim deleted=3 (head 3, floor 1). A reader
// holding token 2 passes the floor check, then two concurrent ingests (hot=4,
// 5) move the horizon to 3 and prune victim's version-2 baseline. Reading on
// separate pool queries, the reader then dropped the tombstone and returned
// token 3, which equals the new floor and stays valid forever. One snapshot
// read sees the state its floor check saw and emits the tombstone.
test("postgres: a prune landing mid-read cannot make the changes feed drop a tombstone", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is not set",
}, async () => {
  await withRetentionLimit("2", async () => {
    const backend = await postgresBackend("cin_cs_epoch_postgres_read_race");
    try {
      await backend.put("cold");
      await backend.put("victim");
      const synced = await backend.list({ changes_since: "beginning" });
      assert.ok(synced.next_changes_since);
      await backend.remove("victim");
      let fired = 0;
      postgresRecordsModule.__setPostgresChangesSinceReadHookForTest(async (point: string) => {
        if (point === "after-floor-read" && fired === 0) {
          fired += 1;
          await backend.put("hot", 1);
          await backend.put("hot", 2);
        }
      });
      const delta = await backend.list({ changes_since: synced.next_changes_since });
      assert.equal(fired, 1, "the hook must have interleaved the prune");
      assert.deepEqual(
        delta.data.map((record) => [record.id, record.deleted === true]),
        [["victim", true]]
      );
      // The writes really did move the horizon past the reader's token.
      const { rows } = await postgresQuery("SELECT changes_floor::int AS changes_floor FROM version_counter");
      assert.ok(rows.some((row) => row.changes_floor > 2));
    } finally {
      postgresRecordsModule.__setPostgresChangesSinceReadHookForTest(null);
      await backend.teardown();
    }
  });
});

// Compaction deletes history rows outside the ingest prune. Retention is off
// here so only compaction can account for them. The policy ignores
// `popularity`, so A@2 (0), A@3 (1) and A@4 (0) share a fingerprint and audit
// mode removes A@3. A client holding token 3 would then resolve A@2 as its
// baseline (popularity 0), see an unchanged A@4 and never learn popularity was
// 1 in between.
test("postgres: compaction expires tokens whose baseline it removed", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is not set",
}, async () => {
  const instanceId = "cin_cs_epoch_postgres_compaction";
  const backend = await postgresBackend(instanceId);
  const pool = new pg.Pool({ connectionString: POSTGRES_URL });
  const runId = `cs_epoch_${Date.now()}`;
  try {
    await backend.put("cold");
    await backend.put("a", 0);
    await backend.put("a", 1);
    const synced = await backend.list({ changes_since: "beginning" });
    assert.ok(synced.next_changes_since);
    await backend.put("a", 0);

    const policy: CompactionPolicy = {
      connectorIds: [CONNECTOR_KEY],
      connectorSource: "test",
      excludeKeys: ["popularity"],
      stream: STREAM,
    };
    const plan = await planCompaction({
      connectorInstanceId: instanceId,
      limitKeys: null,
      policy,
      pool,
      stream: STREAM,
    });
    assert.equal(plan.removableVersions, 1, "audit mode removes the middle version");
    await applyCompaction({ plan, pool, runId });

    await assert.rejects(backend.list({ changes_since: synced.next_changes_since }), { code: "cursor_expired" });
    const fresh = await backend.list({ changes_since: "beginning" });
    assert.deepEqual(ids(fresh), ["a", "cold"]);
  } finally {
    await pool.query(`DROP TABLE IF EXISTS "compact_record_history_backup_${runId}"`);
    await pool.end();
    await backend.teardown();
  }
});
