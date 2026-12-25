// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The index by meaning keeps its place: a stop or a sync costs one page, not
// all of a large source.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { ingestRecord } from "../server/records.ts";
import { reconcileSearchIndexDirtyScope } from "../server/search-index-reconcile.ts";
import {
  __setSemanticRepairPageSizeForTest,
  __setSemanticRepairPhaseHookForTest,
  configureSemanticBackend,
  makeStubBackend,
  resetVectorIndexForTests,
  semanticIndexBackfillForManifest,
} from "../server/search-semantic.ts";
import { markSearchIndexDirtySqlite } from "../server/stores/search-index-dirty-store.ts";
import {
  type PositionEntry,
  type PositionStore,
  positionManifest,
  queuedScope,
  STREAM,
  walkSearchIndexPosition,
} from "./helpers/search-index-position-walk.ts";

const CONNECTOR = "search-position";
const INSTANCE = "cin_search_position";
const KEY = { connectorId: CONNECTOR, connectorInstanceId: INSTANCE, stream: STREAM };
const options = { concurrency: false, timeout: 60_000 } as const;

const store: PositionStore = {
  entries: (instance) =>
    getDb()
      .prepare(
        `SELECT scope_key, record_key, input_identity FROM semantic_search_blob WHERE connector_instance_id = ?
         UNION ALL SELECT scope_key, record_key, input_identity FROM semantic_search_rowid WHERE connector_instance_id = ?`
      )
      .all<PositionEntry>(instance, instance),
  mark: (key, full) => markSearchIndexDirtySqlite(key, new Date().toISOString(), full),
};

for (const kind of ["sqlite-vec", "blob-flat"] as const) {
  test(`generated orders of steps leave the entries of a fresh rebuild (${kind})`, options, async () => {
    resetVectorIndexForTests(kind === "blob-flat" ? kind : undefined);
    initDb(":memory:");
    configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
    try {
      for (let seed = 1; seed <= 200; seed += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: the walks share one database.
        await walkSearchIndexPosition(seed, store);
      }
    } finally {
      configureSemanticBackend(null);
      resetVectorIndexForTests();
      closeDb();
    }
  });
}

async function save(key: string, deferIndexes = true) {
  const outcome = await ingestRecord(
    { connector_id: CONNECTOR, connector_instance_id: INSTANCE },
    {
      data: { id: key, prose: `prose ${key}`, subject: `subject ${key}` },
      emitted_at: "2026-12-24T00:00:00.000Z",
      key,
      stream: STREAM,
    },
    { deferIndexes }
  );
  assert.equal(outcome.accepted, true);
}

async function repair() {
  const scope = await queuedScope(INSTANCE);
  assert.ok(scope, "the source waits for its repair");
  return (await reconcileSearchIndexDirtyScope(scope)).outcome;
}

const finishedFields = () =>
  getDb()
    .prepare("SELECT fields_fingerprint FROM semantic_search_meta WHERE connector_instance_id = ?")
    .get<{ fields_fingerprint: string }>(INSTANCE)?.fields_fingerprint;

/** Six records with two entries each, three records or six entries to a page, on disk so that the server can stop. */
async function withSource(run: (restart: () => void) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "search-position-"));
  const file = join(directory, "db.sqlite");
  const start = () => {
    initDb(file);
    configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
  };
  start();
  try {
    __setSemanticRepairPageSizeForTest(6);
    await registerConnector(positionManifest(CONNECTOR, ["prose", "subject"]), { backfillRetrievalIndexes: false });
    for (const key of ["a", "b", "c", "d", "e", "f"]) {
      // biome-ignore lint/performance/noAwaitInLoops: versions follow the keys.
      await save(key);
    }
    await run(() => {
      __setSemanticRepairPhaseHookForTest(null);
      closeDb();
      start();
    });
  } finally {
    __setSemanticRepairPhaseHookForTest(null);
    __setSemanticRepairPageSizeForTest(null);
    configureSemanticBackend(null);
    closeDb();
    rmSync(directory, { recursive: true });
  }
}

/** Every phase of a pass, in order; `stopAt` ends the server at the first of that name. */
function watch(stopAt?: string) {
  const seen: string[] = [];
  __setSemanticRepairPhaseHookForTest((phase) => {
    if (phase.startsWith("before-backfill")) return;
    seen.push(phase);
    if (phase === stopAt) throw new Error("the server stopped");
  });
  return seen;
}

const count = (seen: readonly string[], phase: string) => seen.filter((one) => one === phase).length;

for (const [step, stopAt, pagesLeft] of [
  ["while records are read", "after-page-publish", 2],
  ["between the entries of a page and its position", "after-field-batch-publish", 3],
  ["while old entries are removed", "before-prune-page", 1],
  ["before the finished mark", "after-verification", 1],
] as const) {
  test(`a restart ${step} goes on where the pass was`, options, async () => {
    await withSource(async (restart) => {
      watch(stopAt);
      assert.equal(await repair(), "failed");
      restart();
      const seen = watch();
      assert.equal(await repair(), "converged");
      assert.equal(count(seen, "before-progress-upsert"), 0, "no pass from the first record");
      assert.ok(count(seen, "after-page-publish") <= pagesLeft, seen.join());
      assert.equal(finishedFields(), '["prose","subject"]');
      assert.equal((await store.entries(INSTANCE)).length, 12);
      assert.equal(await queuedScope(INSTANCE), undefined);
    });
  });
}

for (const [without, described] of [
  ["fields to search", []],
  ["the stream", null],
] as const) {
  test(`a description without ${without} that comes and goes while the server stops loses no entry`, options, async () => {
    await withSource(async (restart) => {
      // A start stores the description that ships with it and then looks at the index. Nothing marks the source.
      const startWith = async (fields: readonly string[] | null) => {
        const manifest = positionManifest(CONNECTOR, fields);
        await registerConnector(manifest, { backfillRetrievalIndexes: false });
        await semanticIndexBackfillForManifest({
          manifest: { ...manifest, storage_binding: { connector_instance_id: INSTANCE } },
        });
      };
      assert.equal(await repair(), "converged");
      let pages = 0;
      __setSemanticRepairPhaseHookForTest((phase, at) => {
        if (at.stream !== STREAM) return;
        if (phase === "before-prune-page") pages += 1;
        if (pages === 2) throw new Error("the server stopped");
      });
      await assert.rejects(startWith(described), /the server stopped/);
      assert.equal((await store.entries(INSTANCE)).length, 6, "the cleanup was halfway");
      restart();
      await startWith(["prose", "subject"]);
      assert.equal((await store.entries(INSTANCE)).length, 12);
      assert.equal(await queuedScope(INSTANCE), undefined);

      await startWith(described);
      assert.equal((await store.entries(INSTANCE)).length, 0);
      assert.equal(finishedFields(), undefined, "a cleanup that ended leaves no mark");
    });
  });
}

test("a source that syncs during every pass over it is read once", options, async () => {
  await withSource(async () => {
    let next = 0;
    let begun = 0;
    __setSemanticRepairPhaseHookForTest(async (phase) => {
      if (phase === "before-progress-upsert") begun += 1;
      if (phase === "after-verification") {
        next += 1;
        await save(`sync-${next}`, false);
      }
    });
    for (let round = 0; round < 6 && (await queuedScope(INSTANCE)); round += 1) {
      await repair();
    }
    assert.equal(begun, 1);
    assert.equal(await queuedScope(INSTANCE), undefined);
  });
});

test("a record saved at the end of a rebuild does not cost the rebuild", options, async () => {
  await withSource(async () => {
    assert.equal(await repair(), "converged");
    await registerConnector(positionManifest(CONNECTOR, ["prose"]), { backfillRetrievalIndexes: false });
    markSearchIndexDirtySqlite(KEY, new Date().toISOString(), true);
    let begun = 0;
    let late = 0;
    __setSemanticRepairPhaseHookForTest(async (phase) => {
      if (phase === "before-progress-upsert") begun += 1;
      if (phase === "after-page-publish" && late < 4) {
        late += 1;
        await save(`late-${late}`);
      }
    });
    for (let round = 0; round < 5 && (await queuedScope(INSTANCE)); round += 1) {
      await repair();
    }
    assert.equal(begun, 1);
    assert.equal(finishedFields(), '["prose"]');
    assert.equal(await queuedScope(INSTANCE), undefined);
    assert.equal((await store.entries(INSTANCE)).length, 10, "one entry for each record");
  });
});

test("a full check that an older server asked for is still owed after the update", options, async () => {
  await withSource(async () => {
    markSearchIndexDirtySqlite(KEY, new Date().toISOString(), true);
    assert.equal(await repair(), "converged");
    // A repair of an older server: a record changed in place, and the queue row as that server marks it.
    getDb()
      .prepare("UPDATE records SET record_json = ? WHERE connector_instance_id = ? AND record_key = 'a'")
      .run(JSON.stringify({ id: "a", prose: "repaired", subject: "subject a" }), INSTANCE);
    getDb()
      .prepare(
        "UPDATE search_index_dirty SET dirty = 1, needs_full_check = 1, revision = revision + 1 WHERE connector_instance_id = ?"
      )
      .run(INSTANCE);
    const before = await store.entries(INSTANCE);
    assert.equal(await repair(), "converged");
    const changed = (await store.entries(INSTANCE)).filter(
      (entry) => !before.some((old) => old.record_key === entry.record_key && old.input_identity === entry.input_identity)
    );
    assert.deepEqual(changed.map((entry) => entry.record_key), ["a"]);
  });
});
