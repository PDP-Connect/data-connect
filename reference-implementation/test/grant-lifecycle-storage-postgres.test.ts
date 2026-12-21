// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const url = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
test("lifecycle PostgreSQL bootstrap creates durable owner-scoped history and credential tables", { skip: url ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  assert.ok(url);
  const grant = `lifecycle-grant-${randomUUID()}`;
  const instruction = `lifecycle-instruction-${randomUUID()}`;
  const digest = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  await initPostgresStorage({ backend: "postgres", databaseUrl: url });
  try {
    await postgresQuery(`INSERT INTO pdpp_lifecycle_grants
      (grant_id, subject_id, client_id, instruction_id, accepted_at, effective_at)
      VALUES ($1, 'owner-a', 'client-a', $2, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')`, [grant, instruction]);
    const retained = `INSERT INTO pdpp_lifecycle_retained_reports
      (report_id, instruction_id, subject_id, arrived_at, reported_at, retained_until)
      VALUES ($1, $2, $3, '2026-01-03T00:00:00Z', '2026-01-02T00:00:00Z', 'unknown')`;
    await postgresQuery(retained, [`report-${grant}`, instruction, "owner-a"]);
    await assert.rejects(postgresQuery(retained, [`incorrect-report-${grant}`, instruction, "owner-b"]));
    await postgresQuery("INSERT INTO pdpp_lifecycle_credentials (token_digest, subject_id, client_id, token_kind) VALUES ($1, 'owner-a', 'client-a', 'refresh_token')", [digest]);
    const covers = "INSERT INTO pdpp_lifecycle_credential_grants (token_digest, grant_id, subject_id, client_id) VALUES ($1, $2, 'owner-a', $3)";
    await assert.rejects(postgresQuery(covers, [digest, grant, "client-b"]));
    await postgresQuery(covers, [digest, grant, "client-a"]);
    await closePostgresStorage();
    await initPostgresStorage({ backend: "postgres", databaseUrl: url });
    const rows = await postgresQuery("SELECT retained_until FROM pdpp_lifecycle_retained_reports WHERE instruction_id = $1", [instruction]);
    assert.deepEqual(rows.rows, [{ retained_until: "unknown" }]);
  } finally {
    await postgresQuery("DELETE FROM pdpp_lifecycle_credential_grants WHERE token_digest = $1", [digest]);
    await postgresQuery("DELETE FROM pdpp_lifecycle_credentials WHERE token_digest = $1", [digest]);
    await postgresQuery("DELETE FROM pdpp_lifecycle_retained_reports WHERE instruction_id = $1", [instruction]);
    await postgresQuery("DELETE FROM pdpp_lifecycle_grants WHERE grant_id = $1", [grant]);
    await closePostgresStorage();
  }
});
