// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Real-PostgreSQL proof that the effective-authority record is committed
 * before the connector process exists (Collection Profile 3.3.9). The SQLite
 * proof is in `effective-authority.test.ts`. Here the connector's first act,
 * before START, is to count the record from its own PostgreSQL connection, so
 * a record still inside an open transaction would be invisible to it.
 */

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { runConnector } from "./helpers/run-bundled-connector.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { makeTemporaryDir } from "./helpers/temp-dir.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const POSTGRES_SKIP = POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset";

const CONNECTOR_ID = "https://registry.pdpp.dev/connectors/test-effective-authority-pg";
const CONNECTION_ID = "cin_test_effective_authority_pg";
const RUN_ID = "run_effective_authority_pg";
const PG_MODULE_PATH = createRequire(import.meta.url).resolve("pg");

test("real PostgreSQL: the authority record is committed before the connector's first act", {
  skip: POSTGRES_SKIP,
  timeout: 30_000,
}, async () => {
  assert.ok(POSTGRES_URL, "Postgres test requires PDPP_TEST_POSTGRES_URL");
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  try {
    await postgresQuery("DELETE FROM spine_events WHERE run_id = $1", [RUN_ID]);
    const dir = makeTemporaryDir("pdpp-effective-authority-pg-");
    const connectorPath = join(dir, "stub.mjs");
    const markerPath = join(dir, "first-act");
    writeFileSync(
      connectorPath,
      `import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
const { Client } = createRequire(import.meta.url)(${JSON.stringify(PG_MODULE_PATH)});
let seen;
const client = new Client({ connectionString: ${JSON.stringify(POSTGRES_URL)} });
try {
  await client.connect();
  const result = await client.query("SELECT COUNT(*)::text AS n FROM spine_events WHERE run_id = $1 AND event_type = 'run.effective_authority'", [${JSON.stringify(RUN_ID)}]);
  seen = result.rows[0].n;
} catch (error) {
  seen = "error: " + error.message;
}
writeFileSync(${JSON.stringify(markerPath)}, seen);
setTimeout(() => process.exit(7), 250);
`,
      "utf8"
    );
    await runConnector({
      admitRunConnection: (input) =>
        Promise.resolve({
          connectorId: input.connectorId,
          connectorInstanceId: input.connectorInstanceId ?? CONNECTION_ID,
          ownerSubjectId: "owner_local",
        }),
      connectorConfigStore: { getActiveRevision: () => Promise.resolve(null) },
      connectorId: CONNECTOR_ID,
      connectorInstanceId: CONNECTION_ID,
      connectorPath,
      detailGapStore: { listPendingGaps: () => Promise.resolve([]) },
      manifest: {
        runtime_requirements: { bindings: { network: { required: true } } },
        streams: [{ name: "noop", primary_key: "id" }],
      },
      onProgress: () => undefined,
      ownerToken: "",
      rsUrl: "http://127.0.0.1:1",
      runId: RUN_ID,
    }).catch(() => undefined);

    assert.equal(
      readFileSync(markerPath, "utf8"),
      "1",
      "the record was already committed when the connector first ran"
    );
  } finally {
    await postgresQuery("DELETE FROM spine_events WHERE run_id = $1", [RUN_ID]).catch(() => undefined);
    await closePostgresStorage();
  }
});
