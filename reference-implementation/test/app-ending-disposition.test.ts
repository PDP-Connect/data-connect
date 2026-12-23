// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import { initDb, closeDb, getDb } from "../server/db.ts";
import { checkEndingDisposition } from "./app-ending-disposition-storage.ts";

test("SQLite explicit keep/delete ends two singles and two package grants with stable instruction evidence", async () => {
  initDb();
  try {
    for (const disposition of ["keep", "delete"] as const) {
      await checkEndingDisposition(async (sql, values) => getDb().prepare(sql).run(...values), disposition);
    }
  } finally { closeDb(); }
});
