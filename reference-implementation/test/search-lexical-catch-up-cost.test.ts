// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Catch-up cost of the lexical search index on SQLite. The first two tests
// fail until catching up costs the new records only; the third is a guard.
// Scenarios: test/helpers/lexical-catch-up-cost.ts.

import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { __setLexicalBackfillPhaseHookForTest } from "../server/search.ts";
import { configureSemanticBackend } from "../server/search-semantic.ts";
import { defineLexicalCatchUpCostTests, INSTANCE_ID, manifest } from "./helpers/lexical-catch-up-cost.ts";

defineLexicalCatchUpCostTests({
  hitsFor: async (recordKeys) =>
    Number(
      getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM lexical_search_index WHERE connector_instance_id = ? AND record_key IN (${recordKeys.map(() => "?").join(",")})`
        )
        .get<{ n: number }>(INSTANCE_ID, ...recordKeys)?.n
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
  setSavedPosition: async (position) => {
    getDb()
      .prepare("UPDATE lexical_search_meta SET indexed_through_version = ? WHERE connector_instance_id = ?")
      .run(position, INSTANCE_ID);
  },
  withStorage: async (body) => {
    initDb(":memory:");
    configureSemanticBackend(null);
    try {
      await registerConnector(manifest());
      await body();
    } finally {
      __setLexicalBackfillPhaseHookForTest(null);
      configureSemanticBackend(null);
      closeDb();
    }
  },
});
