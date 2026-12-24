// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import { initDb, closeDb, getDb } from "../server/db.ts";
import { checkOwnerEndingStorage } from "./owner-ending-storage-checks.ts";

test("SQLite owner-ending review lists only the owner's grants and lifecycle facts", async () => {
  initDb();
  try {
    await checkOwnerEndingStorage(async (sql, values) => getDb().prepare(sql).run(...values));
  } finally { closeDb(); }
});
