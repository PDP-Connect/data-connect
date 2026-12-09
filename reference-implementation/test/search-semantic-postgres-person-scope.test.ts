// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The PostgreSQL semantic readers answer for the person they are given. Each one is called here with the
 * other person's scope, straight on the store, so the answer comes from the statement's own person guard and
 * not from the operation's earlier choice of connections. The same call with the owner's scope still answers.
 */

import assert from "node:assert/strict";

import { registerConnector } from "../server/auth.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import {
  postgresCountSemanticRecords,
  postgresGetSemanticMeta,
  postgresGetSemanticProgress,
  postgresGetSemanticRecord,
  postgresListExistingSemanticIdentitiesForRecords,
  postgresSemanticRecordsPage,
  postgresSemanticSearch,
  postgresUpsertSemanticMeta,
  postgresUpsertSemanticProgress,
} from "../server/postgres-search.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { drainConnectorInstanceIndexWork, ingestRecord } from "../server/records.ts";
import { configureSemanticBackend, encodeScopeKey, makeStubBackend } from "../server/search-semantic.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const CONNECTOR_ID = "two-people-semantic-pg";
const STREAM = "items";
const OWNER = "person_semantic_pg_a";
const OTHER = "person_semantic_pg_b";
const CONNECTION = "cin_semantic_pg_a";

const manifest = withFixtureSourceDeclaration(
  {
    capabilities: { human_interaction: [] },
    connector_id: CONNECTOR_ID,
    display_name: "Semantic person guard",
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

eachBackend("PostgreSQL semantic readers answer only for the person who owns the connection", async () => {
  if (!isPostgresStorageBackend()) {
    // The SQLite readers take the person in their own statements and are covered in search-semantic-two-people.
    return;
  }
  configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
  try {
    await registerConnector(manifest, { backfillRetrievalIndexes: false });
    await postgresQuery(
      `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind,
         source_binding_key, created_at, updated_at)
       VALUES($1, $2, $3, 'Test', 'account', $4, '2026-01-01', '2026-01-01')`,
      [CONNECTION, OWNER, CONNECTOR_ID, `binding-${CONNECTION}`]
    );
    await ingestRecord(
      { connector_id: CONNECTOR_ID, connector_instance_id: CONNECTION },
      { data: { id: "ka", subject: "alpha apple" }, emitted_at: "2026-07-16T00:00:00.000Z", key: "ka", stream: STREAM }
    );
    await drainConnectorInstanceIndexWork();

    const owner = personScopeFromCheckedSubject(OWNER, "owner_session");
    const other = personScopeFromCheckedSubject(OTHER, "owner_session");
    const search = (scope: typeof owner, extra: { limit?: number; recordKeys?: string[] } = {}) =>
      postgresSemanticSearch(scope, {
        connectorId: CONNECTOR_ID,
        connectorInstanceId: CONNECTION,
        queryVector: Array.from({ length: 8 }, (_, index) => (index === 0 ? 1 : 0)),
        scopeKeys: [encodeScopeKey(STREAM, "subject")],
        stream: STREAM,
        ...extra,
      }).then((hits) => hits.map((hit) => hit.recordKey));

    assert.deepEqual(await search(owner), ["ka"], "the owner's own search finds the record");
    assert.deepEqual(await search(other), [], "another person's search finds nothing");
    assert.deepEqual(await search(owner, { recordKeys: ["ka"] }), ["ka"], "the owner's search narrowed to keys finds it");
    assert.deepEqual(await search(other, { recordKeys: ["ka"] }), [], "another person's search narrowed to keys finds nothing");

    const get = (scope: typeof owner) =>
      postgresGetSemanticRecord(scope, { connectorId: CONNECTOR_ID, connectorInstanceId: CONNECTION, recordKey: "ka", stream: STREAM });
    assert.ok(await get(owner), "the owner reads the record");
    assert.equal(await get(other), null, "another person reads no record");
  } finally {
    configureSemanticBackend(null);
  }
});

eachBackend("PostgreSQL semantic maintenance reads answer only for the person who owns the connection", async () => {
  if (!isPostgresStorageBackend()) {
    // The SQLite maintenance reads bind the person in their own statements (searchSemanticRecords*, *GetByStream).
    return;
  }
  configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
  try {
    await registerConnector(manifest, { backfillRetrievalIndexes: false });
    await postgresQuery(
      `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind,
         source_binding_key, created_at, updated_at)
       VALUES($1, $2, $3, 'Test', 'account', $4, '2026-01-01', '2026-01-01')`,
      [CONNECTION, OWNER, CONNECTOR_ID, `binding-${CONNECTION}`]
    );
    await ingestRecord(
      { connector_id: CONNECTOR_ID, connector_instance_id: CONNECTION },
      { data: { id: "ka", subject: "alpha apple" }, emitted_at: "2026-07-16T00:00:00.000Z", key: "ka", stream: STREAM }
    );
    await drainConnectorInstanceIndexWork();
    const identity = { dimensions: 8, distanceMetric: "cosine", fieldsFingerprint: "fp", modelId: "m" };
    await postgresUpsertSemanticMeta({ connectorId: CONNECTOR_ID, connectorInstanceId: CONNECTION, stream: STREAM, ...identity });
    await postgresUpsertSemanticProgress({ connectorId: CONNECTOR_ID, connectorInstanceId: CONNECTION, stream: STREAM, ...identity });

    const owner = personScopeFromCheckedSubject(OWNER, "owner_session");
    const other = personScopeFromCheckedSubject(OTHER, "owner_session");
    const target = { connectorInstanceId: CONNECTION, stream: STREAM };

    assert.equal(await postgresCountSemanticRecords(owner, target), 1, "the owner counts their record");
    assert.equal(await postgresCountSemanticRecords(other, target), 0, "another person counts none");

    const page = (scope: typeof owner) =>
      postgresSemanticRecordsPage(scope, { ...target, lastId: 0, limit: 10 }).then((rows) => rows.map((row) => row.record_key));
    assert.deepEqual(await page(owner), ["ka"], "the owner pages their record");
    assert.deepEqual(await page(other), [], "another person pages none");

    assert.ok(await postgresGetSemanticMeta(owner, target), "the owner reads the index meta");
    assert.equal(await postgresGetSemanticMeta(other, target), null, "another person reads no index meta");
    assert.ok(await postgresGetSemanticProgress(owner, target), "the owner reads the backfill progress");
    assert.equal(await postgresGetSemanticProgress(other, target), null, "another person reads no backfill progress");

    const identities = (scope: typeof owner) =>
      postgresListExistingSemanticIdentitiesForRecords(scope, {
        connectorId: CONNECTOR_ID,
        connectorInstanceId: CONNECTION,
        recordKeys: ["ka"],
        scopeKeys: [encodeScopeKey(STREAM, "subject")],
      }).then((map) => map.size);
    assert.equal(await identities(owner), 1, "the owner reads the index identity of their record");
    assert.equal(await identities(other), 0, "another person reads no index identity");
  } finally {
    configureSemanticBackend(null);
  }
});
