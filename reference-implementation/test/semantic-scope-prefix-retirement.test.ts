// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const storage = readFileSync(new URL("../server/postgres-storage.ts", import.meta.url), "utf8");
const search = readFileSync(new URL("../server/postgres-search.ts", import.meta.url), "utf8");

test("bootstrap never recreates the retired prefix, and only the optional maintenance drops it", () => {
  assert.doesNotMatch(storage, /CREATE INDEX IF NOT EXISTS idx_pg_semantic_search_scope ON/u);
  assert.match(storage, /primary\?\.valid && primary\.ready[\s\S]*?DROP INDEX CONCURRENTLY IF EXISTS idx_pg_semantic_search_scope"/u);
  assert.match(storage, /Redundant semantic scope index cleanup will retry on next start/u);
});

test("binary prefix repair still has the matching binary index", () => {
  assert.match(storage, /idx_pg_semantic_search_scope_c ON semantic_search_blob\(connector_instance_id, \(scope_key COLLATE "C"\), \(record_key COLLATE "C"\)\)/u);
  assert.match(search, /scope_key COLLATE "C" >= \$2 AND scope_key COLLATE "C" < \$3/u);
  assert.match(search, /ORDER BY scope_key COLLATE "C", record_key COLLATE "C" LIMIT \$8/u);
  assert.match(search, /limit = 500,\n {2}withRecords = true,/u, "a page has 500 entries unless a caller asks for less");
});
