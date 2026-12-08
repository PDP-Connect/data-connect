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
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { drainConnectorInstanceIndexWork, ingestRecord } from "../server/records.ts";
import {
  configureSemanticBackend,
  encodeScopeKey,
  hasSemanticIndexState,
  makeStubBackend,
  querySemanticIndexForTests,
  runSemanticSearch,
  semanticIndexDelete,
  semanticIndexDeleteByConnectorStream,
  semanticIndexUpsert,
} from "../server/search-semantic.ts";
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
