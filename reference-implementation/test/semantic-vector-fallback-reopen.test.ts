// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import {
  deleteRecord,
  drainConnectorInstanceIndexWorkForTests,
  ingestRecord,
} from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import {
  configureSemanticBackend,
  makeStubBackend,
  resetVectorIndexForTests,
  runSemanticSearch,
  semanticIndexBackfillForManifest,
} from "../server/search-semantic.ts";
import { SqliteDriver } from "../server/sqlite-driver.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";

const connectorId = "vec-fallback";
const instanceId = "cin_vec_fallback";
const stream = "items";
const date = "2026-07-16T00:00:00.000Z";
const fallbackNote = "semantic_vec_fallback_cleanup_v1";
const target = { connector_id: connectorId, connector_instance_id: instanceId };
const manifest = withFixtureSourceDeclaration(
  {
    capabilities: { human_interaction: [] },
    connector_id: connectorId,
    display_name: connectorId,
    manifest_uri: `https://sources.example/${connectorId}`,
    protocol_version: "0.1.0",
    version: "1.0.0",
    streams: [
      {
        name: stream,
        primary_key: ["id"],
        query: { search: { semantic_fields: ["subject"] } },
        schema: {
          type: "object",
          properties: { id: { type: "string" }, subject: { type: "string" } },
          required: ["id", "subject"],
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
    ],
  },
  { sourceId: `https://sources.example/${connectorId}` },
);

async function search(q: string): Promise<string[]> {
  const binding = {
    connector_id: connectorId,
    connector_instance_id: instanceId,
  };
  const grant = {
    streams: [
      { name: stream, instance_ids: [instanceId], fields: ["subject"] },
    ],
    subject: { id: OWNER_AUTH_DEFAULT_SUBJECT_ID },
  };
  const bound = { ...manifest, storage_binding: binding };
  const result = await runSemanticSearch({
    buildOwnerReadGrantForManifest: () => ({ streams: [{ name: stream }] }),
    getOwnerSubjectId: () => OWNER_AUTH_DEFAULT_SUBJECT_ID,
    opts: {},
    req: { query: { streams: stream, q, limit: 1 } },
    resolveGrantManifest: async () => ({
      manifest: bound,
      storageBinding: binding,
    }),
    resolveOwnerManifestFromScope: async () => ({
      manifest: bound,
      storageBinding: binding,
    }),
    resolveOwnerScopeForConnector: () => ({ storage_binding: binding }),
    resolveOwnerVisibleConnectorIds: () => [connectorId],
    tokenInfo: {
      client_id: "fixture-app",
      grant,
      grant_id: "fixture-grant",
      pdpp_token_kind: "client",
    },
  } as unknown as Parameters<typeof runSemanticSearch>[0]);
  return (result.envelope.data as { record_key: string }[]).map(
    (hit) => hit.record_key,
  );
}

async function put(key: string, subject: string) {
  const result = await ingestRecord(target, {
    data: { id: key, subject },
    emitted_at: date,
    key,
    stream,
  });
  assert.equal(result.accepted, true);
  await drainConnectorInstanceIndexWorkForTests();
}

// Real persistent database plus one simulated unavailable native extension.
// The failed extension load, rather than a mocked search or store, selects blob-flat.
test("a database with vec0 reopens in fallback and cleans the fallback erasures on returning", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "vec-fallback-reopen-"));
  const file = join(folder, "db.sqlite");
  const backend = makeStubBackend({ dimensions: 32 });
  const reopen = () => {
    closeDb();
    resetVectorIndexForTests();
    initDb(file);
  };
  try {
    initDb(file);
    assert.equal(getDb().vectorIndexKind, "sqlite-vec");
    configureSemanticBackend(backend);
    await registerConnector(manifest, { backfillRetrievalIndexes: false });
    await createRequestConnectorInstanceStore().upsert({
      connectorId,
      connectorInstanceId: instanceId,
      createdAt: date,
      displayName: connectorId,
      ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
      sourceBinding: { account: instanceId },
      sourceBindingKey: instanceId,
      sourceKind: "account",
      status: "active",
      updatedAt: date,
    });
    await put("old", "overdraft notice from the bank");
    await put("keep", "a completely different garden");
    assert.equal(
      getDb().prepare("SELECT count(*) AS n FROM semantic_search_vec").get()?.n,
      2,
    );
    assert.deepEqual(await search("overdraft notice from the bank"), ["old"]);
    // A rowid by itself is not identity evidence. The matching instance,
    // scope and record key must also agree before a physical row survives.
    const db = getDb();
    const misleadingRowid = db
      .prepare(`INSERT INTO semantic_search_vec(connector_instance_id, connector_id, scope_key, record_key, embedding)
      VALUES (?, ?, ?, ?, ?)`)
      .run(
        instanceId,
        connectorId,
        JSON.stringify([stream, "subject"]),
        "misleading",
        Buffer.alloc(32 * 4),
      ).lastInsertRowid;
    db.prepare(`INSERT INTO semantic_search_rowid(rowid, connector_instance_id, connector_id, scope_key, record_key)
      VALUES (?, ?, ?, ?, ?)`).run(
      misleadingRowid,
      instanceId,
      connectorId,
      JSON.stringify([stream, "other"]),
      "misleading",
    );
    closeDb();
    resetVectorIndexForTests();
    const extension = t.mock.method(
      SqliteDriver.prototype,
      "loadExtension",
      () => {
        throw new Error("synthetic unavailable vec0 extension");
      },
    );
    try {
      initDb(file);
    } finally {
      extension.mock.restore();
    }
    assert.equal(getDb().vectorIndexKind, "blob-flat");
    const marker = () =>
      getDb()
        .prepare(
          "SELECT status FROM storage_migration_ledger WHERE migration_id = ?",
        )
        .get(fallbackNote);
    assert.equal(
      marker()?.status,
      "pending",
      "fallback records a durable cleanup obligation",
    );
    const beforeFallbackBackfill = await search(
      "overdraft notice from the bank",
    );
    t.diagnostic(
      `Immediate fallback query before startup repair: ${JSON.stringify(beforeFallbackBackfill)}`,
    );
    await semanticIndexBackfillForManifest({
      manifest: { ...manifest, connector_instance_id: instanceId },
      orphanStreamCleanup: false,
    });
    assert.deepEqual(
      await search("overdraft notice from the bank"),
      ["old"],
      "fallback search uses the stored records through the rebuilt blob index",
    );
    await deleteRecord(target, stream, "old");
    await drainConnectorInstanceIndexWorkForTests();
    await put("added", "overdraft notice from the bank plus bonus");
    assert.deepEqual(
      await search("overdraft notice from the bank plus bonus"),
      ["added"],
    );
    // Fail after the orphan deletions, just as the note would be cleared.
    // Reopening must retry the comparison (note and deletes share a transaction).
    const originalPrepare = SqliteDriver.prototype.prepare;
    const failedClear = t.mock.method(
      SqliteDriver.prototype,
      "prepare",
      function (this: InstanceType<typeof SqliteDriver>, sql: string) {
        if (
          sql === "DELETE FROM storage_migration_ledger WHERE migration_id = ?"
        )
          throw new Error("synthetic failure clearing fallback note");
        return originalPrepare.call(this, sql);
      },
    );
    try {
      assert.throws(reopen, /synthetic failure clearing fallback note/);
    } finally {
      failedClear.mock.restore();
    }
    let comparisons = 0;
    const counted = t.mock.method(
      SqliteDriver.prototype,
      "prepare",
      function (this: InstanceType<typeof SqliteDriver>, sql: string) {
        if (
          sql.includes("FROM semantic_search_vec v") &&
          sql.includes("NOT EXISTS")
        )
          comparisons += 1;
        return originalPrepare.call(this, sql);
      },
    );
    try {
      reopen();
      assert.equal(getDb().vectorIndexKind, "sqlite-vec");
      assert.equal(marker(), undefined, "successful cleanup clears the note");
      assert.deepEqual(
        getDb()
          .prepare(
            "SELECT record_key FROM semantic_search_vec ORDER BY record_key",
          )
          .all(),
        [{ record_key: "keep" }],
      );
      assert.deepEqual(await search("overdraft notice from the bank"), [
        "keep",
      ]);
      const addedBeforeBackfill = await search(
        "overdraft notice from the bank plus bonus",
      );
      t.diagnostic(
        `Immediate vec query for a fallback addition before startup repair: ${JSON.stringify(addedBeforeBackfill)}`,
      );
      await semanticIndexBackfillForManifest({
        manifest: { ...manifest, connector_instance_id: instanceId },
        orphanStreamCleanup: false,
      });
      assert.deepEqual(
        await search("overdraft notice from the bank plus bonus"),
        ["added"],
        "normal startup repair adds fallback-only records",
      );
      assert.equal(comparisons, 1);
      reopen();
      assert.equal(
        comparisons,
        1,
        "healthy boot does not run the comparison again",
      );
      assert.equal(marker(), undefined);
      assert.deepEqual(
        await search("overdraft notice from the bank plus bonus"),
        ["added"],
      );
    } finally {
      counted.mock.restore();
    }
  } finally {
    configureSemanticBackend(null);
    resetVectorIndexForTests();
    closeDb();
    rmSync(folder, { recursive: true, force: true });
  }
});

// Search answers before the background check, so a changed record must not be found by its old text meanwhile.
for (const indexed of [true, false]) {
  test(`a record changed without vec0 (${indexed ? "indexed there" : "not indexed yet"}) is not found by its old text on returning`, async (t) => {
    const folder = mkdtempSync(join(tmpdir(), "vec-fallback-changed-"));
    const file = join(folder, "db.sqlite");
    const backend = makeStubBackend({ dimensions: 32 });
    const reopen = (withVec0: boolean) => {
      closeDb();
      resetVectorIndexForTests();
      const extension = withVec0
        ? null
        : t.mock.method(SqliteDriver.prototype, "loadExtension", () => {
            throw new Error("synthetic unavailable vec0 extension");
          });
      try {
        initDb(file);
      } finally {
        extension?.mock.restore();
      }
      assert.equal(getDb().vectorIndexKind, withVec0 ? "sqlite-vec" : "blob-flat");
    };
    const check = () =>
      semanticIndexBackfillForManifest({
        manifest: { ...manifest, connector_instance_id: instanceId },
        orphanStreamCleanup: false,
      });
    const vectors = () =>
      getDb()
        .prepare("SELECT record_key FROM semantic_search_vec ORDER BY record_key")
        .all<{ record_key: string }>()
        .map((row) => row.record_key);
    try {
      initDb(file);
      configureSemanticBackend(backend);
      await registerConnector(manifest, { backfillRetrievalIndexes: false });
      await createRequestConnectorInstanceStore().upsert({
        connectorId,
        connectorInstanceId: instanceId,
        createdAt: date,
        displayName: connectorId,
        ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
        sourceBinding: { account: instanceId },
        sourceBindingKey: instanceId,
        sourceKind: "account",
        status: "active",
        updatedAt: date,
      });
      await put("changed", "overdraft notice from the bank");
      await put("same", "a completely different garden");
      await check();
      assert.deepEqual(await search("overdraft notice from the bank"), ["changed"]);

      reopen(false);
      if (!indexed) configureSemanticBackend(null);
      await put("changed", "train tickets for the summer holiday");
      if (indexed) await check();
      configureSemanticBackend(backend);

      reopen(true);
      assert.deepEqual(vectors(), ["same"], "only the unchanged record keeps its vector");
      assert.deepEqual(await search("overdraft notice from the bank"), ["same"]);
      await check();
      assert.deepEqual(vectors(), ["changed", "same"]);
      assert.deepEqual(await search("train tickets for the summer holiday"), ["changed"]);

      // The other way round: a second fallback must not answer from the entries of the first.
      await put("changed", "recipe for a lemon cake");
      reopen(false);
      assert.deepEqual(await search("train tickets for the summer holiday"), []);
      await check();
      assert.deepEqual(await search("recipe for a lemon cake"), ["changed"]);
    } finally {
      configureSemanticBackend(null);
      resetVectorIndexForTests();
      closeDb();
      rmSync(folder, { recursive: true, force: true });
    }
  });
}

// The unavailable table is the exception, not a license to skip virtual tables.
test("fallback rename still updates readable FTS and later the readable vec0 table", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "vec-fallback-rename-"));
  const file = join(folder, "db.sqlite");
  try {
    initDb(file);
    assert.equal(getDb().vectorIndexKind, "sqlite-vec");
    const db = getDb();
    db.prepare(
      "INSERT INTO connectors(connector_id, manifest, created_at) VALUES ('claude_code', '{}', ?)",
    ).run(date);
    db.prepare(`INSERT INTO lexical_search_index(connector_id, connector_instance_id, stream, record_key, field, text)
      VALUES ('claude_code', 'cin_synthetic', 'items', 'r', 'subject', 'fictional')`).run();
    db.exec(`CREATE VIRTUAL TABLE semantic_search_vec USING vec0(
      connector_instance_id TEXT PARTITION KEY, connector_id TEXT, scope_key TEXT,
      +record_key TEXT, embedding FLOAT[32] distance_metric=cosine)`);
    const scope = JSON.stringify([stream, "subject"]);
    const vector = Buffer.alloc(128);
    vector.writeFloatLE(1, 0);
    // Explicit int64 rowids verify that neither rename nor orphan deletion
    // rounds a physical key through a JavaScript number.
    const rowid = 9007199254740993n;
    const insertVec =
      db.prepare(`INSERT INTO semantic_search_vec(rowid,connector_instance_id,connector_id,scope_key,record_key,embedding)
      VALUES (?,'cin_synthetic',?,?,?,?)`);
    insertVec.run(rowid, "claude_code", scope, "r", vector);
    insertVec.run(9007199254740992n, "other", scope, "orphan-neighbor", vector);
    insertVec.run(9007199254740995n, "other", scope, "orphan-odd", vector);
    db.prepare(`INSERT INTO semantic_search_rowid(rowid,connector_instance_id,connector_id,scope_key,record_key)
      VALUES (?,'cin_synthetic','claude_code',?,'r')`).run(rowid, scope);
    closeDb();
    const unavailable = t.mock.method(
      SqliteDriver.prototype,
      "loadExtension",
      () => {
        throw new Error("synthetic missing vec0");
      },
    );
    try {
      initDb(file);
    } finally {
      unavailable.mock.restore();
    }
    assert.equal(getDb().vectorIndexKind, "blob-flat");
    assert.equal(
      getDb()
        .prepare(
          "SELECT connector_id FROM lexical_search_index WHERE record_key = 'r'",
        )
        .get()?.connector_id,
      "claude-code",
    );
    assert.equal(
      getDb()
        .prepare(
          "SELECT connector_id FROM semantic_search_rowid WHERE record_key = 'r'",
        )
        .get()?.connector_id,
      "claude-code",
    );
    closeDb();
    initDb(file);
    assert.equal(getDb().vectorIndexKind, "sqlite-vec");
    assert.equal(
      getDb()
        .prepare(
          "SELECT connector_id FROM semantic_search_vec WHERE record_key = 'r'",
        )
        .get()?.connector_id,
      "claude-code",
    );
    assert.deepEqual(
      getDb()
        .prepare(
          "SELECT CAST(rowid AS TEXT) AS rowid, record_key FROM semantic_search_vec",
        )
        .all(),
      [{ rowid: String(rowid), record_key: "r" }],
    );
  } finally {
    closeDb();
    rmSync(folder, { recursive: true, force: true });
  }
});
