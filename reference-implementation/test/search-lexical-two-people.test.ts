// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { type BindParams, iterateDynamicSqlAcknowledged } from "../lib/db.ts";
import { registerConnector } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { postgresLexicalCountIndexableTextValues, postgresLexicalSearch } from "../server/postgres-search.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { drainConnectorInstanceIndexWork, ingestRecord } from "../server/records.ts";
import { buildSearchPlanForGrant, runLexicalSearch } from "../server/search.ts";
import { sqliteCountIndexableTextValues } from "../server/search-index-counts.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const CONNECTOR = "two-people-lexical";
const STREAM = "items";
const ACCOUNTS = [
  { instance: "cin_lexical_a", person: "person_lexical_a" },
  { instance: "cin_lexical_b", person: "person_lexical_b" },
] as const;
const manifest = withFixtureSourceDeclaration(
  {
    capabilities: { human_interaction: [] },
    connector_id: CONNECTOR,
    display_name: "Lexical scope contract",
    manifest_uri: `https://registry.pdpp.dev/connectors/${CONNECTOR}`,
    protocol_version: "0.1.0",
    streams: [{
      name: STREAM,
      primary_key: ["id"],
      query: { search: { lexical_fields: ["title"] } },
      schema: {
        properties: { id: { type: "string" }, title: { type: "string" } },
        required: ["id", "title"],
        type: "object",
      },
      selection: { fields: true, resources: true },
      semantics: "mutable_state",
    }],
    version: "1.0.0",
  },
  { sourceId: `https://registry.pdpp.dev/connectors/${CONNECTOR}` }
);

async function seedSearch(): Promise<void> {
  await registerConnector(manifest, { backfillRetrievalIndexes: false });
  for (const [index, { instance, person }] of ACCOUNTS.entries()) {
    const values = [instance, person, CONNECTOR, instance];
    const sql = `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name,
       source_kind, source_binding_key, created_at, updated_at)
     VALUES(?, ?, ?, 'Test', 'account', ?, '2026-01-01', '2026-01-01')`;
    if (isPostgresStorageBackend()) {
      let position = 0;
      await postgresQuery(sql.replace(/\?/gu, () => `$${++position}`), values);
    } else {
      getDb().prepare(sql).run(...values);
    }

    for (const suffix of ["first", "second"]) {
      const key = `${index}-${suffix}`;
      await ingestRecord(
        { connector_id: CONNECTOR, connector_instance_id: instance },
        { data: { id: key, title: `Oranges ${suffix}` }, emitted_at: "2026-07-16T00:00:00.000Z", key, stream: STREAM }
      );
    }
  }
  await drainConnectorInstanceIndexWork();
}

function ownerSearch(person: string, cursor?: string) {
  return runLexicalSearch({
    buildOwnerReadGrantForManifest: () => ({ streams: [{ name: STREAM }] }),
    getOwnerSubjectId: () => person,
    req: { query: { q: "oranges", limit: "1", ...(cursor ? { cursor } : {}) } },
    resolveGrantManifest: () => ({ manifest }),
    resolveOwnerManifestFromScope: (scope) => ({
      manifest,
      storageBinding: scope.storage_binding as { connector_instance_id: string },
    }),
    resolveOwnerScopeForConnector: () => ({ storage_binding: { connector_id: CONNECTOR } }),
    resolveOwnerVisibleConnectorIds: () => [CONNECTOR],
    tokenInfo: { pdpp_token_kind: "owner", subject_id: person },
  });
}

eachBackend("lexical search pages retain the checked owner's visibility", async () => {
  await seedSearch();
  for (const [index, { person }] of ACCOUNTS.entries()) {
    const first = (await ownerSearch(person)).envelope;
    const cursor = first.next_cursor;
    assert.ok(typeof cursor === "string");
    const next = (await ownerSearch(person, cursor)).envelope;
    const results = [first.data, next.data].flat() as Array<{ record_key: string }>;
    assert.deepEqual(new Set(results.map((result) => result.record_key)), new Set([`${index}-first`, `${index}-second`]));
  }
});

eachBackend("lexical index readers count and select only rows in the supplied person scope", async () => {
  await seedSearch();
  const owner = personScopeFromCheckedSubject(ACCOUNTS[0].person, "owner_session");
  const other = personScopeFromCheckedSubject(ACCOUNTS[1].person, "owner_session");
  const connectorInstanceId = ACCOUNTS[0].instance;
  const countArgs = { connectorInstanceId, declaredFields: ["title"], stream: STREAM };
  if (isPostgresStorageBackend()) {
    assert.equal(await postgresLexicalCountIndexableTextValues(owner, countArgs), 2);
    assert.equal(await postgresLexicalCountIndexableTextValues(other, countArgs), 0);
    const searchArgs = {
      connectorId: CONNECTOR,
      connectorInstanceId,
      q: "oranges",
      recordKeys: ["0-first"],
      searchableFields: ["title"],
      stream: STREAM,
    };
    assert.deepEqual((await postgresLexicalSearch(owner, searchArgs)).map((row) => row.record_key), ["0-first"]);
    assert.deepEqual(await postgresLexicalSearch(other, searchArgs), []);
    return;
  }

  const sqliteCount = (scope: typeof owner) => sqliteCountIndexableTextValues({
    ...countArgs,
    iterateDynamicSql: (sql, params) => iterateDynamicSqlAcknowledged(sql, params as BindParams),
    jsonPathForField: (field) => `$.${field}`,
    scope,
  });
  assert.equal(sqliteCount(owner), 2);
  assert.equal(sqliteCount(other), 0);
  const plan = {
    connectorId: CONNECTOR,
    connectorInstanceId,
    grant: { streams: [{ instance_ids: [connectorInstanceId], name: STREAM, resources: ["0-first"] }] },
    manifest,
    streamsFilter: null,
  };
  assert.deepEqual(buildSearchPlanForGrant(owner, plan)[0]?.candidateRecordKeys, ["0-first"]);
  assert.deepEqual(buildSearchPlanForGrant(other, plan)[0]?.candidateRecordKeys, []);
});
