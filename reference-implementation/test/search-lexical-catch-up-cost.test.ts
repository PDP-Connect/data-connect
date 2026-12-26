// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Catch-up cost of the lexical search index on SQLite. The first two tests
// fail until catching up costs the new records only; the third is a guard.
// Scenarios: test/helpers/lexical-catch-up-cost.ts.

import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { __setLexicalBackfillPhaseHookForTest } from "../server/search.ts";
import { configureSemanticBackend } from "../server/search-semantic.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { markSearchIndexDirtySqlite } from "../server/stores/search-index-dirty-store.ts";
import { CONNECTOR_ID, defineLexicalCatchUpCostTests, INSTANCE_ID, manifest } from "./helpers/lexical-catch-up-cost.ts";

// Index writes wait until a source was not saved to for a while. No test here is about that wait.
process.env.PDPP_INGEST_BACKGROUND_QUIET_MS = "1";

defineLexicalCatchUpCostTests({
  markFullCheck: async () => {
    markSearchIndexDirtySqlite({ connectorId: CONNECTOR_ID, connectorInstanceId: INSTANCE_ID, stream: "items" }, new Date().toISOString(), true);
  },
  hitsFor: async (recordKeys) =>
    Number(
      getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM lexical_search_index WHERE connector_instance_id = ? AND record_key IN (${recordKeys.map(() => "?").join(",")})`
        )
        .get<{ n: number }>(INSTANCE_ID, ...recordKeys)?.n
    ),
  indexDump: async () =>
    getDb()
      .prepare("SELECT record_key, field, text FROM lexical_search_index WHERE connector_instance_id = ?")
      .all<{ field: string; record_key: string; text: string }>(INSTANCE_ID)
      .map((row) => `${row.record_key}|${row.field}|${row.text}`)
      .sort(),
  indexedFieldCounts: async () =>
    Object.fromEntries(
      getDb()
        .prepare(
          "SELECT field, COUNT(*) AS n FROM lexical_search_index WHERE connector_instance_id = ? GROUP BY field"
        )
        .all<{ field: string; n: number }>(INSTANCE_ID)
        .map((row) => [row.field, Number(row.n)])
    ),
  indexedRows: async () =>
    Number(
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM lexical_search_index WHERE connector_instance_id = ?")
        .get<{ n: number }>(INSTANCE_ID)?.n
    ),
  indexedText: async (recordKey) =>
    getDb()
      .prepare("SELECT text FROM lexical_search_index WHERE connector_instance_id = ? AND record_key = ? ORDER BY field")
      .all<{ text: string }>(INSTANCE_ID, recordKey)
      .map((row) => row.text),
  removeRecordsWithoutTombstone: async (throughVersion) => {
    getDb()
      .prepare("DELETE FROM records WHERE connector_instance_id = ? AND stream = 'items' AND version <= ?")
      .run(INSTANCE_ID, throughVersion);
  },
  renameIndexedKey: async (from, to) => {
    getDb()
      .prepare("UPDATE lexical_search_index SET record_key = ? WHERE connector_instance_id = ? AND record_key = ?")
      .run(to, INSTANCE_ID, from);
  },
  savedPosition: async () => {
    const row = getDb()
      .prepare("SELECT indexed_through_version AS position FROM lexical_search_meta WHERE connector_instance_id = ? AND stream = 'items'")
      .get<{ position: number | null }>(INSTANCE_ID);
    return row?.position === null || row?.position === undefined ? null : Number(row.position);
  },
  setSavedPosition: async (position) => {
    getDb()
      .prepare("UPDATE lexical_search_meta SET indexed_through_version = ? WHERE connector_instance_id = ?")
      .run(position, INSTANCE_ID);
  },
  tieVersions: async (afterVersion, version) => {
    getDb()
      .prepare("UPDATE records SET version = ? WHERE connector_instance_id = ? AND stream = 'items' AND version > ?")
      .run(version, INSTANCE_ID, afterVersion);
  },
  withStorage: async (body) => {
    initDb(":memory:");
    configureSemanticBackend(null);
    try {
      await registerConnector(manifest());
      // The connection row carries the record-reset generation a stream reset advances.
      getDb()
        .prepare(
          `INSERT INTO connector_instances(
             connector_instance_id, owner_subject_id, connector_id, display_name, status,
             source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
           ) VALUES(?, ?, ?, 'fixture', 'active', 'account', ?, '{}', ?, ?, NULL)`
        )
        .run(INSTANCE_ID, OWNER_AUTH_DEFAULT_SUBJECT_ID, CONNECTOR_ID, INSTANCE_ID, "2026-07-16T00:00:00.000Z", "2026-07-16T00:00:00.000Z");
      await body();
    } finally {
      __setLexicalBackfillPhaseHookForTest(null);
      configureSemanticBackend(null);
      closeDb();
    }
  },
});
