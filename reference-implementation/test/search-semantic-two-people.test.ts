// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Two people share one install and each has a connection with semantic search turned on. Person B's scope sees
 * none of person A's search index (state, vectors, hits), and cannot write or delete in it, whichever way B
 * names A's connection. Person A can still do all of it, so the refusals are not a broken setup. Both backends.
 */

import assert from "node:assert/strict";

import { registerConnector } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { type PersonScope, personScopeFromCheckedSubject, runAsRequest, systemScope } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import {
  deleteAllRecords,
  deleteConnectionRecordRowsPostgres,
  deleteConnectionRecordRowsSqlite,
  drainConnectorInstanceIndexWork,
  enumerateConnectionStreams,
  ingestRecord,
  teardownConnectionSearchProjection,
} from "../server/records.ts";
import {
  configureSemanticBackend,
  encodeScopeKey,
  hasSemanticIndexState,
  makeStubBackend,
  querySemanticIndexForTests,
  resolveSemanticConnectionScope,
  runSemanticSearch,
  semanticIndexDelete,
  semanticIndexDeleteByConnectorStream,
  semanticIndexUpsert,
} from "../server/search-semantic.ts";
import {
  createPostgresConnectorInstanceStore,
  createSqliteConnectorInstanceStore,
} from "../server/stores/connector-instance-store.ts";
import {
  deletePostgresRecordRejectionsForConnectionWithClient,
  deleteSqliteRecordRejectionsForConnectionWithinTransaction,
} from "../server/stores/record-rejection-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const PERSON_A = "person_semantic_a";
const PERSON_B = "person_semantic_b";
const CONNECTOR_ID = "two-people-semantic";
const CIN_A = "cin_two_people_semantic_a";
const CIN_B = "cin_two_people_semantic_b";
const STREAM = "items";

const manifest = withFixtureSourceDeclaration(
  {
    capabilities: { human_interaction: [] },
    connector_id: CONNECTOR_ID,
    display_name: "Two people semantic probe",
    manifest_uri: `https://registry.pdpp.dev/connectors/${CONNECTOR_ID}`,
    protocol_version: "0.1.0",
    streams: [
      {
        name: STREAM,
        primary_key: ["id"],
        query: { search: { semantic_fields: ["subject"] } },
        schema: {
          properties: { id: { type: "string" }, subject: { type: "string" } },
          required: ["id", "subject"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
    ],
    version: "1.0.0",
  },
  { sourceId: `https://registry.pdpp.dev/connectors/${CONNECTOR_ID}` }
);

const scopeA = personScopeFromCheckedSubject(PERSON_A, "owner_session");
const scopeB = personScopeFromCheckedSubject(PERSON_B, "owner_session");

async function exec(sql: string, params: unknown[] = []): Promise<void> {
  if (isPostgresStorageBackend()) {
    let index = 0;
    await postgresQuery(
      sql.replace(/\?/gu, () => `$${++index}`),
      params
    );
    return;
  }
  getDb()
    .prepare(sql)
    .run(...params);
}

async function addConnection(id: string, owner: string): Promise<void> {
  await exec(
    `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind,
       source_binding_key, created_at, updated_at)
     VALUES(?, ?, ?, 'Test', 'account', ?, '2026-01-01', '2026-01-01')`,
    [id, owner, CONNECTOR_ID, `binding-${id}`]
  );
}

/** How many vectors the index holds for one connection, whichever way the backend stores them. */
async function vectorCount(connectorInstanceId: string): Promise<number> {
  // On SQLite the vec0 table holds the vectors themselves; a refused write must leave it unchanged too, not only the sidecar.
  const tables = isPostgresStorageBackend()
    ? ["semantic_search_blob"]
    : ["semantic_search_blob", "semantic_search_rowid", ...(getDb().vectorIndexKind === "sqlite-vec" ? ["semantic_search_vec"] : [])];
  let total = 0;
  for (const table of tables) {
    if (isPostgresStorageBackend()) {
      const { rows } = await postgresQuery<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM ${table} WHERE connector_instance_id = $1`,
        [connectorInstanceId]
      );
      total += Number(rows[0]?.n ?? 0);
    } else {
      const row = getDb()
        .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE connector_instance_id = ?`)
        .get(connectorInstanceId) as { n: number } | undefined;
      total += Number(row?.n ?? 0);
    }
  }
  return total;
}

async function withTwoPeople(body: () => Promise<void>): Promise<void> {
  configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
  try {
    await registerConnector(manifest, { backfillRetrievalIndexes: false });
    await addConnection(CIN_A, PERSON_A);
    await addConnection(CIN_B, PERSON_B);
    for (const [instance, key, subject] of [
      [CIN_A, "ka", "alpha apple"],
      [CIN_B, "kb", "alpha banana"],
    ] as const) {
      await ingestRecord(
        { connector_id: CONNECTOR_ID, connector_instance_id: instance },
        { data: { id: key, subject }, emitted_at: "2026-07-16T00:00:00.000Z", key, stream: STREAM }
      );
    }
    await drainConnectorInstanceIndexWork();
    await body();
  } finally {
    configureSemanticBackend(null);
  }
}

function ownerSearch(person: string) {
  const tokenInfo = { pdpp_token_kind: "owner" as const, subject_id: person };
  return {
    buildOwnerReadGrantForManifest: (stored: { streams?: Array<{ name: string }> }) => ({
      streams: (stored.streams || []).map((stream) => ({ name: stream.name })),
    }),
    getOwnerSubjectId: () => person,
    opts: {},
    req: { query: { q: "alpha" } },
    resolveGrantManifest: () => {
      throw new Error("an owner search does not resolve a client grant");
    },
    resolveOwnerManifestFromScope: (scope: Record<string, unknown>) => {
      const binding = scope.storage_binding as { connector_id: string; connector_instance_id?: string };
      const projected = {
        ...manifest,
        storage_binding: {
          connector_id: binding.connector_id,
          ...(binding.connector_instance_id ? { connector_instance_id: binding.connector_instance_id } : {}),
        },
      };
      return Promise.resolve({ manifest: projected, ownerScope: scope, storageBinding: projected.storage_binding });
    },
    resolveOwnerScopeForConnector: (connectorId: string) => ({
      owner_subject_id: person,
      public_scope: "polyfill",
      source: { id: connectorId, kind: "connector" },
      storage_binding: { connector_id: connectorId },
    }),
    resolveOwnerVisibleConnectorIds: () => [CONNECTOR_ID],
    tokenInfo,
  } as unknown as Parameters<typeof runSemanticSearch>[0];
}

/** A client token for `person` whose grant names `instanceId`, which may be someone else's connection. */
function clientSearch(person: string, instanceId: string) {
  const grant = {
    streams: [{ fields: ["subject"], instance_ids: [instanceId], name: STREAM }],
    subject: { id: person },
  };
  const pinned = { connector_id: CONNECTOR_ID, connector_instance_id: instanceId };
  return {
    buildOwnerReadGrantForManifest: () => grant,
    getOwnerSubjectId: () => person,
    opts: {},
    req: { query: { q: "alpha" } },
    resolveGrantManifest: () =>
      Promise.resolve({ manifest: { ...manifest, storage_binding: pinned }, storageBinding: pinned }),
    resolveOwnerManifestFromScope: (scope: Record<string, unknown>) =>
      Promise.resolve({ manifest, ownerScope: scope, storageBinding: pinned }),
    resolveOwnerScopeForConnector: (connectorId: string) => ({
      owner_subject_id: person,
      public_scope: "polyfill",
      source: { id: connectorId, kind: "connector" },
      storage_binding: { connector_id: connectorId },
    }),
    resolveOwnerVisibleConnectorIds: () => [CONNECTOR_ID],
    tokenInfo: {
      client_id: "cl_two_people_semantic",
      grant,
      grant_id: "grt_two_people_semantic",
      pdpp_token_kind: "client" as const,
      subject_id: person,
    },
  } as unknown as Parameters<typeof runSemanticSearch>[0];
}

async function hitKeys(args: Parameters<typeof runSemanticSearch>[0]): Promise<string[]> {
  const { envelope } = await runSemanticSearch(args);
  return ((envelope.data as Array<{ record_key: string }> | undefined) ?? []).map((hit) => hit.record_key).sort();
}

eachBackend("semantic index state: person B sees none of person A's", async () => {
  await withTwoPeople(async () => {
    assert.equal(await hasSemanticIndexState(scopeA, { connectorInstanceId: CIN_A, stream: STREAM }), true);
    assert.equal(await hasSemanticIndexState(scopeB, { connectorInstanceId: CIN_B, stream: STREAM }), true);
    assert.equal(
      await hasSemanticIndexState(scopeB, { connectorInstanceId: CIN_A, stream: STREAM }),
      false,
      "person B must not learn that person A's connection has index state"
    );
    assert.equal(await hasSemanticIndexState(scopeA, { connectorInstanceId: CIN_B, stream: STREAM }), false);
  });
});

eachBackend("semantic index writes: person B cannot add to or remove from person A's index", async () => {
  await withTwoPeople(async () => {
    const before = await vectorCount(CIN_A);
    assert.ok(before > 0, "person A's record is indexed");

    await semanticIndexUpsert(scopeB, {
      connectorId: CONNECTOR_ID,
      connectorInstanceId: CIN_A,
      data: { subject: "mallory was here" },
      declaredFields: ["subject"],
      recordKey: "intruder",
      stream: STREAM,
    });
    assert.equal(await vectorCount(CIN_A), before, "a write by B added nothing to A's index");

    await semanticIndexDelete(scopeB, {
      connectorId: CONNECTOR_ID,
      connectorInstanceId: CIN_A,
      recordKey: "ka",
      stream: STREAM,
    });
    assert.equal(await vectorCount(CIN_A), before, "a delete by B removed nothing from A's index");

    await semanticIndexDeleteByConnectorStream(scopeB, {
      connectorId: CONNECTOR_ID,
      connectorInstanceId: CIN_A,
      stream: STREAM,
    });
    assert.equal(await vectorCount(CIN_A), before, "a stream delete by B removed nothing from A's index");
    assert.equal(await hasSemanticIndexState(scopeA, { connectorInstanceId: CIN_A, stream: STREAM }), true);

    // Person A can do the same to their own index.
    await semanticIndexDelete(scopeA, {
      connectorId: CONNECTOR_ID,
      connectorInstanceId: CIN_A,
      recordKey: "ka",
      stream: STREAM,
    });
    assert.ok((await vectorCount(CIN_A)) < before, "person A can remove from their own index");
    assert.ok((await vectorCount(CIN_B)) > 0, "person B's index is untouched");
  });
});

eachBackend("semantic search: person B's search returns none of person A's records", async () => {
  await withTwoPeople(async () => {
    assert.deepEqual(await hitKeys(ownerSearch(PERSON_A)), ["ka"]);
    assert.deepEqual(await hitKeys(ownerSearch(PERSON_B)), ["kb"]);
  });
});

eachBackend("semantic search: a grant for person B that names person A's connection finds nothing", async () => {
  await withTwoPeople(async () => {
    assert.deepEqual(await hitKeys(clientSearch(PERSON_A, CIN_A)), ["ka"], "person A finds their own record");
    assert.deepEqual(await hitKeys(clientSearch(PERSON_B, CIN_A)), [], "person B does not find A's record by naming it");
  });
});

eachBackend("semantic index query: person B's scope gets no hit from person A's connection, named or not", async () => {
  await withTwoPeople(async () => {
    const query = (scope: typeof scopeA, connectorInstanceId: string | null) =>
      querySemanticIndexForTests(scope, {
        connectorId: CONNECTOR_ID,
        connectorInstanceId,
        q: "alpha apple",
        scopeKeys: [encodeScopeKey(STREAM, "subject")],
      }).then((hits) => hits.map((hit) => hit.recordKey).sort());
    assert.deepEqual(await query(scopeA, CIN_A), ["ka"], "person A's own query finds their record");
    assert.deepEqual(await query(scopeB, CIN_A), [], "person B's query on A's named connection finds nothing");
    const overBoth = (await Promise.all([CIN_A, CIN_B].map((id) => query(scopeB, id)))).flat().sort();
    assert.deepEqual(overBoth, ["kb"], "a list of connections that holds A's yields only B's own record");
    if (!isPostgresStorageBackend()) {
      assert.deepEqual(await query(scopeB, null), ["kb"], "an unnamed query by B reaches only B's connections");
    }
  });
});

eachBackend("semantic index query (SQLite): a named connection still answers when its sidecar row is missing", async () => {
  if (isPostgresStorageBackend() || getDb().vectorIndexKind !== "sqlite-vec") {
    return; // only the vec0 index keeps a sidecar row beside each vector
  }
  await withTwoPeople(async () => {
    getDb().prepare("DELETE FROM semantic_search_rowid WHERE connector_instance_id = ?").run(CIN_A);
    const hits = await querySemanticIndexForTests(scopeA, {
      connectorId: CONNECTOR_ID,
      connectorInstanceId: CIN_A,
      q: "alpha apple",
      scopeKeys: [encodeScopeKey(STREAM, "subject")],
    });
    assert.deepEqual(hits.map((hit) => hit.recordKey), ["ka"], "the vec0 entry answers without its sidecar row");
    const other = await querySemanticIndexForTests(scopeB, {
      connectorId: CONNECTOR_ID,
      connectorInstanceId: CIN_A,
      q: "alpha apple",
      scopeKeys: [encodeScopeKey(STREAM, "subject")],
    });
    assert.deepEqual(other, [], "person B still gets nothing from A's connection");
  });
});

// --- Deleting a connection, and deleting one stream, as the person who asks. ---

function purgeCollaborators() {
  return {
    deleteRecordRejectionsPostgres: (client: unknown, connectorInstanceId: string, ownerSubjectId: string) =>
      deletePostgresRecordRejectionsForConnectionWithClient(
        client as Parameters<typeof deletePostgresRecordRejectionsForConnectionWithClient>[0],
        { connectorInstanceId, ownerSubjectId }
      ),
    deleteRecordRejectionsSqlite: (connectorInstanceId: string, ownerSubjectId: string) =>
      deleteSqliteRecordRejectionsForConnectionWithinTransaction({ connectorInstanceId, ownerSubjectId }),
    deleteRecordRowsPostgres: (client: unknown, connectorInstanceId: string) =>
      deleteConnectionRecordRowsPostgres(client as Parameters<typeof deleteConnectionRecordRowsPostgres>[0], connectorInstanceId),
    deleteRecordRowsSqlite: (connectorInstanceId: string) => deleteConnectionRecordRowsSqlite(connectorInstanceId),
    enumerateStreams: (storageTarget: { connector_id: string; connector_instance_id: string }) =>
      enumerateConnectionStreams(storageTarget),
    teardownProjection: (args: {
      scope: PersonScope;
      connectorId: string;
      connectorInstanceId: string;
      streams: string[];
      deletedRecordCount: number;
    }) => teardownConnectionSearchProjection(args),
  };
}

function purgeAs(scope: PersonScope, connectorInstanceId: string, ownerSubjectId: string) {
  const store = isPostgresStorageBackend() ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
  return store.deleteConnection(scope, connectorInstanceId, {
    now: "2026-07-17T00:00:00.000Z",
    ownerSubjectId,
    purge: purgeCollaborators(),
  });
}

async function connectionRowCount(connectorInstanceId: string): Promise<number> {
  if (isPostgresStorageBackend()) {
    const { rows } = await postgresQuery<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM connector_instances WHERE connector_instance_id = $1",
      [connectorInstanceId]
    );
    return Number(rows[0]?.n ?? 0);
  }
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM connector_instances WHERE connector_instance_id = ?")
    .get(connectorInstanceId) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

eachBackend("connection purge: person B cannot purge person A's connection, and A's index stays", async () => {
  await withTwoPeople(async () => {
    const before = await vectorCount(CIN_A);
    assert.ok(before > 0, "person A's record is indexed");
    // B names A's connection under B's own scope, and again with A named as the owner.
    for (const owner of [PERSON_B, PERSON_A]) {
      await assert.rejects(
        () => purgeAs(scopeB, CIN_A, owner),
        (error: unknown) => (error as { code?: string }).code === "connector_instance_not_found"
      );
    }
    assert.equal(await connectionRowCount(CIN_A), 1, "A's connection is still there");
    assert.equal(await vectorCount(CIN_A), before, "A's index rows are untouched");
    assert.equal(await hasSemanticIndexState(scopeA, { connectorInstanceId: CIN_A, stream: STREAM }), true);
  });
});

eachBackend("connection purge: person A's purge tears down only A's index, even after the row is gone", async () => {
  await withTwoPeople(async () => {
    const bBefore = await vectorCount(CIN_B);
    assert.ok(bBefore > 0, "person B's record is indexed");
    await purgeAs(scopeA, CIN_A, PERSON_A);
    assert.equal(await connectionRowCount(CIN_A), 0, "A's connection row is deleted before the teardown runs");
    assert.equal(await vectorCount(CIN_A), 0, "A's index rows went with it");
    assert.equal(await vectorCount(CIN_B), bBefore, "B's index rows are untouched");
    assert.equal(await hasSemanticIndexState(scopeB, { connectorInstanceId: CIN_B, stream: STREAM }), true);
  });
});

eachBackend("stream delete: person B's bulk delete of B's stream leaves A's index alone", async () => {
  await withTwoPeople(async () => {
    const aBefore = await vectorCount(CIN_A);
    assert.ok((await vectorCount(CIN_B)) > 0, "person B's record is indexed");
    await deleteAllRecords(scopeB, { connector_id: CONNECTOR_ID, connector_instance_id: CIN_B }, STREAM);
    assert.equal(await vectorCount(CIN_B), 0, "B's stream is gone from B's index");
    assert.equal(await vectorCount(CIN_A), aBefore, "A's index rows are untouched");
    // B's scope cannot reach A's index through a stream delete either.
    await semanticIndexDeleteByConnectorStream(scopeB, {
      connectorId: CONNECTOR_ID,
      connectorInstanceId: CIN_A,
      stream: STREAM,
    });
    assert.equal(await vectorCount(CIN_A), aBefore, "a stream delete under B's scope removes nothing of A's");
  });
});

eachBackend("connection with no row: indexed for one person's install, and its scope never reaches an owned connection", async () => {
  await withTwoPeople(async () => {
    const CIN_NONE = "cin_two_people_semantic_ownerless";
    // Provider-native records are keyed by an id that has no connector_instances row.
    await ingestRecord(
      { connector_id: CONNECTOR_ID, connector_instance_id: CIN_NONE },
      { data: { id: "kn", subject: "alpha native" }, emitted_at: "2026-07-16T00:00:00.000Z", key: "kn", stream: STREAM }
    );
    await drainConnectorInstanceIndexWork();
    assert.equal(await connectionRowCount(CIN_NONE), 0, "the connection has no row");
    assert.ok((await vectorCount(CIN_NONE)) > 0, "its record is still indexed");

    const system = systemScope("test: resolve the scope for a connection with and without a row");
    await assert.rejects(
      runAsRequest(() => resolveSemanticConnectionScope(system, CIN_NONE)),
      /a request cannot start install-wide maintenance/
    );
    const ownerless = await resolveSemanticConnectionScope(system, CIN_NONE);
    assert.equal(ownerless.kind, "system");
    const owned = await resolveSemanticConnectionScope(system, CIN_A);
    assert.equal(owned.kind, "person");
    assert.equal(owned.personId, PERSON_A, "an owned connection keeps its owner");

    // The ownerless scope reads and writes only the rowless connection.
    const aBefore = await vectorCount(CIN_A);
    const bBefore = await vectorCount(CIN_B);
    await semanticIndexUpsert(ownerless, {
      connectorId: CONNECTOR_ID,
      connectorInstanceId: CIN_A,
      data: { subject: "intruder" },
      declaredFields: ["subject"],
      recordKey: "intruder",
      stream: STREAM,
    });
    assert.equal(await vectorCount(CIN_A), aBefore, "ownerless maintenance cannot insert into an owned index");
    await semanticIndexDeleteByConnectorStream(ownerless, {
      connectorId: CONNECTOR_ID,
      connectorInstanceId: CIN_A,
      stream: STREAM,
    });
    await semanticIndexDeleteByConnectorStream(ownerless, {
      connectorId: CONNECTOR_ID,
      connectorInstanceId: CIN_B,
      stream: STREAM,
    });
    assert.equal(await vectorCount(CIN_A), aBefore, "the ownerless scope changed nothing of A's");
    assert.equal(await vectorCount(CIN_B), bBefore, "the ownerless scope changed nothing of B's");

    await semanticIndexDeleteByConnectorStream(ownerless, {
      connectorId: CONNECTOR_ID,
      connectorInstanceId: CIN_NONE,
      stream: STREAM,
    });
    assert.equal(await vectorCount(CIN_NONE), 0, "the ownerless scope can clear the rowless connection's own index");
  });
});
