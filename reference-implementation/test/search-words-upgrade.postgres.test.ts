// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// After an update that splits texts into other words, the word index is brought up to date by reading it in storage
// order. These tests move, hold, replace and append rows while that walk runs, and stop it in the middle.

import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  __setLexicalWordsUpgradePhaseHookForTest,
  oldWordsPassesHeld,
  upgradeLexicalWords,
} from "../server/search-words-upgrade.ts";
import { lexicalIndexFingerprint, postgresSearchDocument } from "../server/search-words.ts";
import { reconcileSearchIndexDirtyScope } from "../server/search-index-reconcile.ts";
import { systemScope } from "../server/person-scope.ts";
import { __setLexicalPageRetryWaitForTest } from "../server/search-priority.ts";
import { currentStorageGeneration } from "../server/storage-generation.ts";
import { registerConnector } from "../server/auth.ts";
import { startServer } from "../server/index.ts";
import { __setLexicalBackfillPhaseHookForTest } from "../server/search.ts";
import { createAlreadyAdmittedTestDatabaseChildAttachment } from "../server/postgres-test-database-guard.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { CONNECTOR_ID, dirtyScope, ingestOne, INSTANCE_ID, manifest } from "./helpers/lexical-catch-up-cost.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
const OLD = '["subject"]';
const NEW = `${OLD}|words:fts5-unicode61`;
const ROWS = 1500;
let databaseCount = 0;

/** About 1,000 characters, so the rows fill several pages of the walk; the link's words differ between the two splitters. */
const text = (key: string) => `https://example.org/${key}/part ${"filler words ".repeat(75)}`;

/** One old row per key, as the version before wrote them, in an index that is complete through its last version. */
async function seed(keys: readonly string[], stream = "items"): Promise<void> {
  await postgresQuery(
    `INSERT INTO lexical_search_index(connector_id, connector_instance_id, stream, record_key, field, value, document)
     SELECT $1, $2, $3, k, 'subject', v, to_tsvector('simple', v) FROM unnest($4::text[], $5::text[]) AS u(k, v)`,
    [CONNECTOR_ID, INSTANCE_ID, stream, keys, keys.map(text)]
  );
}

async function seedMeta(stream: string, fingerprint: string, position: number | null): Promise<void> {
  await postgresQuery(
    `INSERT INTO lexical_search_meta(connector_id, connector_instance_id, stream, fields_fingerprint, updated_at, indexed_through_version)
     VALUES($1, $2, $3, $4, '2026-07-16T00:00:00.000Z', $5)`,
    [CONNECTOR_ID, INSTANCE_ID, stream, fingerprint, position]
  );
}

const keys = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => `k${from + index}`);

async function staleRows(stream = "items"): Promise<string[]> {
  const { rows } = await postgresQuery<{ document: string; record_key: string; value: string }>(
    "SELECT record_key, value, document::text AS document FROM lexical_search_index WHERE stream = $1",
    [stream]
  );
  const expected = await postgresQuery<{ document: string }>(
    "SELECT d::tsvector::text AS document FROM unnest($1::text[]) WITH ORDINALITY AS u(d, n) ORDER BY n",
    [rows.map((row) => postgresSearchDocument(row.value))]
  );
  return rows.filter((row, index) => row.document !== expected.rows[index]?.document).map((row) => row.record_key);
}

async function fingerprint(stream = "items"): Promise<string | undefined> {
  const { rows } = await postgresQuery<{ f: string }>(
    "SELECT fields_fingerprint AS f FROM lexical_search_meta WHERE stream = $1",
    [stream]
  );
  return rows[0]?.f;
}

const upgrade = (signal: AbortSignal | null = null) => {
  const lines: string[] = [];
  return upgradeLexicalWords({
    generation: currentStorageGeneration(),
    log: (line) => lines.push(line),
    scope: systemScope("test"),
    signal,
  }).then(() => lines);
};

/** Runs `act` once, when the walk first reaches `phase` of a page behind the first one. */
function once(phase: "page-read" | "page-written", act: () => Promise<unknown>, first = 1): void {
  let done = false;
  __setLexicalWordsUpgradePhaseHookForTest(async (at, from) => {
    if (!done && at === phase && from >= first) {
      done = true;
      await act();
    }
  });
}

function words(name: string, body: (databaseUrl: string) => Promise<void>): void {
  test(name, { concurrency: false, skip: POSTGRES_URL ? false : "needs PostgreSQL", timeout: 120_000 }, async () => {
    databaseCount += 1;
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: POSTGRES_URL as string,
        databaseName: `pdpp_test_words_upgrade_${process.pid.toString(16).padStart(8, "0").slice(-8)}_${databaseCount}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        try {
          await body(databaseUrl);
        } finally {
          __setLexicalWordsUpgradePhaseHookForTest(null);
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  });
}

words("every row gets the new words, and the stream keeps its position and its texts", async () => {
  await seed(keys(0, ROWS));
  await seedMeta("items", OLD, 77);
  assert.equal((await staleRows()).length, ROWS);
  const lines = await upgrade();
  assert.deepEqual(await staleRows(), []);
  const { rows } = await postgresQuery<{ f: string; p: string }>(
    "SELECT fields_fingerprint AS f, indexed_through_version::text AS p FROM lexical_search_meta"
  );
  assert.deepEqual(rows, [{ f: NEW, p: "77" }]);
  assert.equal(lexicalIndexFingerprint(["subject"]), NEW);
  assert.equal(lines.filter((line) => line.includes("reading all rows once more")).length, 1, "one walk rewrites, one checks");
  assert.deepEqual(await upgrade(), [], "nothing is left to do");
});

words("a stream that was never complete, and one that already has the new words, stay as they are", async () => {
  await seed(keys(0, 3), "unfinished");
  await seedMeta("unfinished", OLD, null);
  await seed(keys(0, 3), "done");
  await seedMeta("done", NEW, 5);
  await seed(keys(0, 3));
  await seedMeta("items", OLD, 5);
  await upgrade();
  assert.equal(await fingerprint("unfinished"), OLD);
  assert.equal((await staleRows("unfinished")).length, 3);
  assert.equal((await staleRows("done")).length, 3, "a row of a finished stream is not touched");
  assert.equal(await fingerprint(), NEW);
});

words("a row that a sync rewrites between the read and the write keeps the text and words of the sync", async () => {
  await seed(keys(0, ROWS));
  await seedMeta("items", OLD, 1);
  const { rows } = await postgresQuery<{ k: string }>(
    "SELECT record_key AS k FROM lexical_search_index WHERE ctid >= '(70,0)' ORDER BY ctid LIMIT 1"
  );
  const key = rows[0]?.k;
  once("page-read", () =>
    postgresQuery("UPDATE lexical_search_index SET value = 'newer text', document = $2::tsvector WHERE record_key = $1", [
      key,
      postgresSearchDocument("newer text"),
    ])
  );
  await upgrade();
  const after = await postgresQuery<{ v: string }>("SELECT value AS v FROM lexical_search_index WHERE record_key = $1", [key]);
  assert.deepEqual(after.rows, [{ v: "newer text" }]);
  assert.deepEqual(await staleRows(), []);
});

words("a table that PostgreSQL rewrites in the middle leaves no old row, although rows changed places", async () => {
  await seed(keys(0, ROWS));
  await seedMeta("items", OLD, 1);
  await postgresQuery("CREATE INDEX words_reverse ON lexical_search_index (reverse(record_key))");
  once("page-written", async () => {
    await postgresQuery("DELETE FROM lexical_search_index WHERE record_key LIKE 'k1__'");
    await postgresQuery("CLUSTER lexical_search_index USING words_reverse");
  });
  await upgrade();
  assert.deepEqual(await staleRows(), []);
  assert.equal(await fingerprint(), NEW);
});

words("an old row that lands in free space behind the walk is found by the walk that checks", async () => {
  await seed(keys(0, ROWS));
  await seedMeta("items", OLD, 1);
  once(
    "page-written",
    async () => {
      // Free the first blocks and move a row there that still has its old words.
      await postgresQuery("DELETE FROM lexical_search_index WHERE ctid < '(20,0)'");
      await postgresQuery("VACUUM lexical_search_index");
      await seed(["moved"]);
      const { rows } = await postgresQuery<{ behind: boolean }>(
        "SELECT ctid < '(64,0)'::tid AS behind FROM lexical_search_index WHERE record_key = 'moved'"
      );
      assert.deepEqual(rows, [{ behind: true }]);
    },
    64
  );
  await upgrade();
  assert.deepEqual(await staleRows(), []);
});

words("old rows appended behind the end the walk began with get the new words too", async () => {
  await seed(keys(0, ROWS));
  await seedMeta("items", OLD, 1);
  once("page-written", () => seed(keys(ROWS, ROWS * 2)));
  await upgrade();
  assert.deepEqual(await staleRows(), []);
  assert.equal(await fingerprint(), NEW);
});

words("a walk stopped in the middle says nothing is done, and the next start finishes it", async () => {
  await seed(keys(0, ROWS));
  await seedMeta("items", OLD, 1);
  const stop = new AbortController();
  once("page-written", async () => stop.abort(new Error("shutdown")), 0);
  await assert.rejects(upgrade(stop.signal), /shutdown/);
  const left = (await staleRows()).length;
  assert.ok(left > 0 && left < ROWS, `${left} rows left`);
  assert.equal(await fingerprint(), OLD);
  await upgrade();
  assert.deepEqual(await staleRows(), []);
  assert.equal(await fingerprint(), NEW);
});

words("a row that a sync holds is not waited for, and gets its words when the sync is over", async () => {
  await seed(keys(0, 20));
  await seedMeta("items", OLD, 1);
  const writer = await getPostgresPool().connect();
  try {
    await writer.query("BEGIN");
    await writer.query("SELECT 1 FROM lexical_search_index WHERE record_key = 'k7' FOR UPDATE");
    let rounds = 0;
    __setLexicalWordsUpgradePhaseHookForTest(async (phase) => {
      if (phase === "page-written") {
        rounds += 1;
        if (rounds === 1) {
          assert.deepEqual(await staleRows(), ["k7"]);
          assert.equal(await fingerprint(), OLD);
          await writer.query("ROLLBACK");
        }
      }
    });
    await upgrade();
  } finally {
    writer.release();
  }
  assert.deepEqual(await staleRows(), []);
  assert.equal(await fingerprint(), NEW);
});

words("a row held through several tries keeps the stream marked as old until it has its words", async () => {
  await seed(["k7"]);
  await seedMeta("items", OLD, 1);
  const writer = await getPostgresPool().connect();
  const marks: (string | undefined)[] = [];
  try {
    await writer.query("BEGIN");
    await writer.query("SELECT 1 FROM lexical_search_index WHERE record_key = 'k7' FOR UPDATE");
    __setLexicalWordsUpgradePhaseHookForTest(async (phase) => {
      if (phase === "page-written" && marks.length < 4) {
        marks.push(await fingerprint());
        if (marks.length === 4) {
          await writer.query("ROLLBACK");
        }
      }
    });
    await upgrade();
  } finally {
    writer.release();
  }
  assert.deepEqual(marks, [OLD, OLD, OLD, OLD]);
  assert.deepEqual(await staleRows(), []);
  assert.equal(await fingerprint(), NEW);
});

words("rows that swap places between the read and the write never get each other's words", async () => {
  await seed(keys(0, ROWS));
  await seedMeta("items", OLD, 1);
  await seed(keys(0, ROWS), "done");
  await postgresQuery("UPDATE lexical_search_index SET document = to_tsvector('simple', record_key) WHERE stream = 'done'");
  await seedMeta("done", NEW, 1);
  const finished = async () =>
    (
      await postgresQuery<{ row: string }>(
        "SELECT record_key || document::text AS row FROM lexical_search_index WHERE stream = 'done' ORDER BY record_key"
      )
    ).rows;
  const before = await finished();
  await postgresQuery("CREATE INDEX words_reverse ON lexical_search_index (reverse(record_key), stream)");
  // One transaction wrote all rows, so their xmin is the same and only the key tells them apart.
  await postgresQuery("UPDATE lexical_search_index SET value = value");
  // The first page then holds rows of both streams; the second CLUSTER puts only rows of "done" there.
  await postgresQuery("CLUSTER lexical_search_index USING words_reverse");
  once("page-read", () => postgresQuery("CLUSTER lexical_search_index USING lexical_search_index_pkey"), 0);
  await upgrade();
  assert.deepEqual(await finished(), before);
  assert.deepEqual(await staleRows(), []);
});

/** Refuses the first `times` updates of `table`, as PostgreSQL does when a lock is held past its limit. */
async function refuseUpdates(table: string, times: number): Promise<void> {
  await postgresQuery("CREATE SEQUENCE refusals");
  await postgresQuery(`CREATE FUNCTION refuse() RETURNS trigger AS $$
    BEGIN
      IF nextval('refusals') <= ${times} THEN
        RAISE EXCEPTION 'canceling statement due to lock timeout' USING ERRCODE = '55P03';
      END IF;
      RETURN NULL;
    END; $$ LANGUAGE plpgsql`);
  await postgresQuery(
    `CREATE TRIGGER refuse AFTER UPDATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION refuse()`
  );
}

for (const [what, table] of [
  ["a page", "lexical_search_index"],
  ["the mark at the end", "lexical_search_meta"],
] as const) {
  words(`a lock on ${what} that passes its limit costs a wait, not the whole walk`, async () => {
    await seed(keys(0, ROWS));
    await seedMeta("items", OLD, 1);
    await refuseUpdates(table, 3);
    __setLexicalPageRetryWaitForTest(1);
    try {
      const lines = await upgrade();
      assert.equal(lines.filter((line) => line.includes("reading all rows once more")).length, 1);
    } finally {
      __setLexicalPageRetryWaitForTest(null);
    }
    assert.deepEqual(await staleRows(), []);
    assert.equal(await fingerprint(), NEW);
  });
}

words("a queued stream waits for the running walk without a failure, and then reads only what is new", async () => {
  await registerConnector(manifest());
  await ingestOne("a", text("a"));
  await reconcileSearchIndexDirtyScope(await dirtyScope());
  await postgresQuery("UPDATE lexical_search_index SET document = to_tsvector('simple', value)");
  await postgresQuery("UPDATE lexical_search_meta SET fields_fingerprint = $1", [OLD]);
  await ingestOne("b", text("b"));
  let during: string | undefined;
  once(
    "page-read",
    async () => {
      during = (await reconcileSearchIndexDirtyScope(await dirtyScope())).outcome;
    },
    0
  );
  await upgrade();
  assert.equal(during, "incomplete");
  const { rows: attempts } = await postgresQuery<{ n: number }>("SELECT attempts AS n FROM search_index_dirty WHERE stream = 'items'");
  assert.deepEqual(attempts, [{ n: 0 }]);
  const scope = await dirtyScope();
  assert.equal((await reconcileSearchIndexDirtyScope(scope)).outcome, "converged");
  assert.deepEqual(await staleRows(), []);
  const { rows } = await postgresQuery<{ n: number }>("SELECT COUNT(*)::int AS n FROM lexical_search_index");
  assert.deepEqual(rows, [{ n: 2 }]);
});

/** The connection the records belong to: a pass over a whole connector goes through its connections. */
async function connect(): Promise<void> {
  const now = new Date().toISOString();
  await createRequestConnectorInstanceStore().upsert({
    connectorId: CONNECTOR_ID,
    connectorInstanceId: INSTANCE_ID,
    createdAt: now,
    displayName: "Words",
    ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
    sourceBinding: { account: INSTANCE_ID },
    sourceBindingKey: INSTANCE_ID,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  } as never);
}

/** Other work of the start can meet the registration in a deadlock. PostgreSQL then undoes it whole, so it is sent again. */
async function registerNextVersion(tries = 5): Promise<void> {
  try {
    await registerConnector({ ...manifest(), version: "0.2.0" });
  } catch (error) {
    if ((error as { code?: string }).code !== "40P01" || tries === 1) {
      throw error;
    }
    await registerNextVersion(tries - 1);
  }
}

/** `admission` is made while the database is still empty: a server refuses a test database that already has records. */
const start = (databaseUrl: string, reconcile: () => Promise<void>, admission?: string) =>
  startServer({
    asPort: 0,
    databaseUrl,
    dbPath: ":memory:",
    quiet: true,
    reconcilePolyfillManifestsImpl: reconcile as never,
    rsPort: 0,
    storageBackend: "postgres",
    ...(admission === undefined ? {} : { testOnlyAlreadyAdmittedPostgresChildAttachment: admission }),
  });

for (const [what, walkFails] of [
  ["the walk alone gives it its new words", false],
  ["its own pass does so when the walk fails", true],
] as const) {
  words(`nothing starts a pass over a stream with old words while the server starts, and ${what}`, async (databaseUrl) => {
    const admission = await createAlreadyAdmittedTestDatabaseChildAttachment(databaseUrl);
    await registerConnector(manifest());
    await connect();
    await ingestOne("a", text("a"));
    await reconcileSearchIndexDirtyScope(await dirtyScope());
    await postgresQuery("UPDATE lexical_search_index SET document = to_tsvector('simple', value)");
    await postgresQuery("UPDATE lexical_search_meta SET fields_fingerprint = $1", [OLD]);
    await ingestOne("b", text("b"));
    let rebuilds = 0;
    __setLexicalBackfillPhaseHookForTest(async (phase) => {
      rebuilds += phase === "before-meta-publication" ? 1 : 0;
    });
    let walked = 0;
    __setLexicalWordsUpgradePhaseHookForTest(async (phase) => {
      walked += phase === "page-read" ? 1 : 0;
      if (walkFails) {
        throw new Error("the walk fails");
      }
    });
    let before: unknown;
    // Runs where the server registers the connectors of the new version, before the walk begins.
    const server = await start(databaseUrl, async () => {
      const queue = (await reconcileSearchIndexDirtyScope(await dirtyScope())).outcome;
      await registerNextVersion();
      before = { fingerprint: await fingerprint(), queue, rebuilds, walked };
    }, admission);
    try {
      await server.startupBackfillDone;
      assert.deepEqual(before, { fingerprint: OLD, queue: "incomplete", rebuilds: 0, walked: 0 });
      assert.ok(walked > 0);
      assert.equal(rebuilds, walkFails ? 1 : 0);
      assert.equal(await fingerprint(), NEW);
      assert.deepEqual(await staleRows(), []);
      const { rows } = await postgresQuery<{ n: number }>("SELECT COUNT(*)::int AS n FROM lexical_search_index");
      assert.deepEqual(rows, [{ n: 2 }], "the record that arrived before the start is found too");
      assert.equal(oldWordsPassesHeld(), false);
    } finally {
      __setLexicalBackfillPhaseHookForTest(null);
      await closeTestServer(server);
    }
  });
}

words("a server without connectors, or whose registration of connectors fails, holds nothing back afterwards", async (databaseUrl) => {
  for (const reconcile of [() => Promise.resolve(), () => Promise.reject(new Error("registration fails"))]) {
    let during = false;
    // biome-ignore lint/performance/noAwaitInLoops: one server at a time.
    const server = await start(databaseUrl, () => {
      during = oldWordsPassesHeld();
      return reconcile();
    });
    try {
      await server.startupBackfillDone;
      assert.equal(during, true);
      assert.equal(oldWordsPassesHeld(), false);
    } finally {
      await closeTestServer(server);
    }
  }
});
