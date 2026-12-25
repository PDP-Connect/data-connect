// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What a search for words finds, and what it says about it, on SQLite. The
// tests are in helpers/word-search-suite.ts; PostgreSQL runs the same ones.

import { closeDb, getDb, initDb } from "../server/db.ts";
import { defineWordSearchTests } from "./helpers/word-search-suite.ts";

defineWordSearchTests({
  database: "sqlite",
  holdsEveryWord: true,
  meaningEntries: (instance) =>
    ["semantic_search_blob", "semantic_search_rowid"]
      .map((table) =>
        Number(
          getDb()
            .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE connector_instance_id = ?`)
            .get<{ n: number }>(instance)?.n
        )
      )
      .reduce((sum, n) => sum + n, 0),
  withDatabase: async (run) => {
    initDb(":memory:");
    try {
      await run();
    } finally {
      closeDb();
    }
  },
});
