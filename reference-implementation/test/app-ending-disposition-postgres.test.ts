// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import test from "node:test";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { checkEndingDisposition, checkServerEndingReasons } from "./app-ending-disposition-storage.ts";

async function onPostgres(check: (write: Parameters<typeof checkServerEndingReasons>[0]) => Promise<void>) {
  await withTemporaryPostgresDatabase({
    connectionString: configuredPostgresTestUrl as string,
    databaseName: `dc_ending_${randomUUID().replaceAll("-", "")}`,
    closeConnections: closePostgresStorage,
  }, async databaseUrl => {
    await initPostgresStorage({ backend: "postgres", databaseUrl });
    await check(async (sql, values) => {
      let bind = 0;
      return postgresQuery(sql.replaceAll("?", () => `$${++bind}`), values);
    });
  });
}

test("Postgres keeps why this server ended a grant", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await onPostgres(checkServerEndingReasons);
});

test("Postgres delete ends two singles and two package grants with stable instruction evidence", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await onPostgres(write => checkEndingDisposition(write, "delete"));
});
