// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { registerDynamicClient, updateRegisteredClientName } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";

const REFUSED = { code: "invalid_client_metadata" };
/** Each built-in name as it is, and with other case and spaces. */
const NAMES = [
  "DataConnect command line",
  "DataConnect web pages",
  "DataConnect syncs",
  "  dataconnect   COMMAND line ",
  "DATACONNECT WEB PAGES",
  "DataConnect  Syncs",
];

test("built-in names stay with the built-in keys, at registration and at rename", async () => {
  initDb(":memory:");
  try {
    for (const client_name of NAMES) {
      // biome-ignore lint/performance/noAwaitInLoops: one registration after another
      await assert.rejects(registerDynamicClient({ client_name }), REFUSED, client_name);
    }
    const app = await registerDynamicClient(
      { client_name: "DataConnect syncs helper" },
      { issuer_subject_id: "invented-owner" }
    );
    for (const clientName of NAMES) {
      // biome-ignore lint/performance/noAwaitInLoops: one rename after another
      await assert.rejects(
        updateRegisteredClientName(app.client_id, { actingSubjectId: "invented-owner", clientName }),
        REFUSED,
        clientName
      );
    }
    const renamed = await updateRegisteredClientName(app.client_id, {
      actingSubjectId: "invented-owner",
      clientName: "Invented app",
    });
    assert.equal(renamed.client_name, "Invented app");
  } finally {
    closeDb();
  }
});
