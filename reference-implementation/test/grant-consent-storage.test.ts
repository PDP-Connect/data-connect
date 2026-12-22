// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { readOwnerGrantConsent } from "../server/stores/grant-consent-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const at = "2026-12-01T00:00:00.000Z";
type Write = (sql: string, values: string[]) => Promise<unknown>;

async function exercise(write: Write, reopen?: () => Promise<void>) {
  const owner = scopeFor("consent-owner");
  const other = scopeFor("someone-else");
  const source = { kind: "connector", id: "fixture-source" };
  const common = {
    subject: { id: "consent-owner" },
    client: { client_id: "fixture-client", client_display: { name: "Original name" } },
  };
  const display_values = [
    { id: "display.name", language: null, value: "Declared source" },
    { id: "streams[notes].display.label", language: "fr", value: "Notes" },
    { id: "streams[notes].display.fields[date].meaning", language: "fr", value: "Date de création" },
    { id: "streams[other-notes].display.fields[date].meaning", language: null, value: "Original date" },
  ];
  const single = {
    ...common, version: "reference.approval-review.v1",
    client_claims: { commitments: ["  Exactly retained  "] },
    display_values,
    resolved_streams: [{ name: "notes", fields: ["id"] }],
  };
  for (const id of ["single", "batch", "empty"]) {
    await write("INSERT INTO grants(grant_id,subject_id,client_id,grant_json,access_mode,issued_at,status) VALUES(?,?,?,?,'continuous',?,'revoked')",
      [id, "consent-owner", "fixture-client", "{}", at]);
  }
  const pending = (id: string, grant: string, artifact: unknown) => write(
    "INSERT INTO pending_consents(device_code,user_code,params_json,status,subject_id,grant_id,created_at,expires_at,approved_at,approval_review_revision,approval_review_json) VALUES(?,?,?,'approved',?,?,?,?,?,?,?)",
    [id, id + "-code", "{}", "consent-owner", grant, at, at, at, id + "-revision", JSON.stringify(artifact)]
  );
  await pending("review-single", "single", single);
  await write("INSERT INTO grant_packages(package_id,subject_id,client_id,package_json,created_at,approved_at) VALUES(?,?,?,?,?,?)",
    ["package", "consent-owner", "fixture-client", "{}", at, at]);
  await write("INSERT INTO grant_package_members(package_id,grant_id,token_id,source_json,added_at) VALUES(?,?,?,?,?)",
    ["package", "batch", "fixture-member-id", JSON.stringify(source), at]);
  await pending("review-batch", "package", {
    ...common, version: "reference.batch-approval-review.v1", approved_source_indexes: [1, 2],
    sources: [
      { index: 1, source: { kind: "connector", id: "unrelated-source" }, client_claims: { commitments: ["Not this grant"] } },
      { index: 2, source, client_claims: null, resolved_streams: [{ name: "other-notes", fields: ["id"] }] },
    ],
  });
  const displayed = { client: { client_id: "fixture-client", display: { name: "Original name" }, display_name: "Original name" } };
  const retained = await readOwnerGrantConsent("single", owner);
  assert.deepStrictEqual(retained, { kind: "review", value: {
    object: "grant_consent", grant_id: "single", approved_at: at,
    evidence: { review_digest: "review-single-revision", streams: [{ name: "notes", fields: ["id"] }],
      client_claims: { commitments: ["  Exactly retained  "], attributed_to: "Original name" }, displayed, display_values },
  } });
  assert.deepStrictEqual(await readOwnerGrantConsent("single", other), { kind: "grant_not_found" });
  assert.deepStrictEqual(await readOwnerGrantConsent("absent", other), { kind: "grant_not_found" });
  assert.deepStrictEqual(await readOwnerGrantConsent("empty", owner), { kind: "review_not_found" });
  const batch = await readOwnerGrantConsent("batch", owner);
  assert.deepStrictEqual(batch, { kind: "review", value: {
    object: "grant_consent", grant_id: "batch", approved_at: at,
    evidence: { review_digest: "review-batch-revision", streams: [{ name: "other-notes", fields: ["id"] }], displayed },
  } });
  if (reopen) {
    await reopen();
    assert.deepStrictEqual(await readOwnerGrantConsent("single", owner), retained);
    assert.deepStrictEqual(await readOwnerGrantConsent("single", other), { kind: "grant_not_found" });
  }
}

test("SQLite owner retained review is person-bound, exact and source-specific after ending", async () => {
  initDb();
  try {
    await exercise(async (sql, values) => getDb().prepare(sql).run(...values));
  } finally { closeDb(); }
});

test("Postgres owner retained review keeps exact approved text and language after reopening storage", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withTemporaryPostgresDatabase({
    connectionString: configuredPostgresTestUrl as string,
    databaseName: `dc_consent_${randomUUID().replaceAll("-", "")}`,
    closeConnections: closePostgresStorage,
  }, async databaseUrl => {
    await initPostgresStorage({ backend: "postgres", databaseUrl });
    await exercise(async (sql, values) => {
      let bind = 0;
      return postgresQuery(sql.replaceAll("?", () => `$${++bind}`), values);
    }, async () => {
      await closePostgresStorage();
      await initPostgresStorage({ backend: "postgres", databaseUrl });
    });
  });
});
