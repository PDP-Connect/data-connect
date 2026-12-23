// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { bootstrapPostgresSchema, closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { upgradeGrantRequiredFields } from "../server/required-fields-upgrade.ts";
import { GRANT_REQUIRED_FIELDS_MIGRATION_ID, retainedFieldsFor } from "../server/required-fields-upgrade-evidence.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const SOURCE = { id: "https://source.example/notes", kind: "connector" };
const NOW = "2026-08-11T12:00:00Z";
const STREAM = { name: "notes", fields: ["id", "title"], instance_ids: ["read-first"] };
const base = {
  version: "0.2.0",
  source: SOURCE,
  source_declaration: { version: "notes-v1" },
  subject: { id: "owner-fixture" },
};

const snapshot = {
  snapshot_version: "reference.source-declaration-snapshot.v1",
  source: SOURCE,
  declaration_version: "notes-v1",
  declaration: {
    declaration_version: "notes-v1",
    display: { name: "Example Notes" },
    extensions: {},
    protocol_version: "0.1.0",
    publisher: { id: "https://publisher.example/notes" },
    source: SOURCE,
    streams: [{
      consent_time_field: "updated_at",
      name: "notes",
      primary_key: ["id"],
      schema: {
        properties: { id: { type: "string" }, title: { type: "string" }, updated_at: { format: "date-time", type: "string" } },
        required: ["id", "updated_at"],
        type: "object",
      },
      selection: { fields: true, resources: true },
      semantics: "mutable_state",
    }],
  },
};

const emptyFields = () => undefined;

test("legacy grants retain order, numeric precision and only the approved subset of required fields", () => {
  const original = '{"version":"0.1.0","streams":[{"instance_ids":[],"name":"notes","retained":12345678901234567890,"fields":["title","id"]},{"name":"unknown","fields":[],"instance_ids":[]}]}';
  assert.equal(
    upgradeGrantRequiredFields(original, (name) => name === "notes" ? ["id", "missing", "title"] : undefined),
    '{"version":"0.1.0","streams":[{"instance_ids":[],"name":"notes","retained":12345678901234567890,"fields":["title","id"],"required_fields":["id","title"]},{"name":"unknown","fields":[],"instance_ids":[],"required_fields":[]}]}',
  );
});

test("mixed, new, damaged and ineligible grant rows are not changed", () => {
  const newer = { ...STREAM, required_fields: [] };
  const old = (streams: unknown) => JSON.stringify({ ...base, streams });
  for (const text of [
    old([newer, STREAM]),
    old([newer]),
    old([{ ...STREAM, required_fields: null }]),
    old([{ ...STREAM, fields: {} }]),
    old([{ ...STREAM, instance_ids: null }]),
    old([]),
    "[{",
    '{"version":"0.3.0","streams":[{"name":"notes","fields":[],"instance_ids":[]}]}',
  ]) {
    assert.equal(upgradeGrantRequiredFields(text, emptyFields), undefined, text);
  }
});

test("SQLite upgrades grants and their replay copies once using the issued consent snapshot", () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-grant-required-fields-"));
  const path = join(dir, "storage.sqlite");
  const old = JSON.stringify({ ...base, grant_id: "grant-old", streams: [STREAM] });
  const legacyWithoutEvidence = JSON.stringify({ ...base, grant_id: "grant-without-evidence", streams: [STREAM] });
  const expected = JSON.stringify({ ...base, grant_id: "grant-old", streams: [{ ...STREAM, required_fields: ["id"] }] });

  assert.deepEqual(retainedFieldsFor(old, [], { source_declaration_snapshot: snapshot })("notes"), ["id", "updated_at"]);
  assert.equal(retainedFieldsFor(old, [], {
    source_declaration_snapshot: { ...snapshot, declaration_version: "notes-v2" },
  })("notes"), undefined);
  const ledger = () => getDb().prepare(
    "SELECT status,changed_rows,attempt_count FROM storage_migration_ledger WHERE migration_id=?",
  ).get(GRANT_REQUIRED_FIELDS_MIGRATION_ID);
  const readGrant = (id: string) => (getDb().prepare("SELECT grant_json FROM grants WHERE grant_id=?").get(id) as
    { grant_json: string }).grant_json;
  try {
    initDb(path);
    assert.deepEqual(ledger(), { status: "complete", changed_rows: 0, attempt_count: 1 });
    // Represent a database last opened before the migration existed.
    getDb().prepare("DELETE FROM storage_migration_ledger WHERE migration_id=?").run(GRANT_REQUIRED_FIELDS_MIGRATION_ID);
    const insert = getDb().prepare(`INSERT INTO grants(grant_id,subject_id,client_id,grant_json,access_mode,issued_at)
      VALUES(?,'owner-fixture','client-fixture',?,'continuous',?)`);
    insert.run("grant-old", old, NOW);
    insert.run("grant-without-evidence", legacyWithoutEvidence, NOW);
    getDb().prepare(`INSERT INTO pending_consents(device_code,user_code,params_json,status,subject_id,grant_id,created_at,expires_at,approved_at,approval_review_digest)
      VALUES('device-fixture','user-fixture',?,'approved','owner-fixture','grant-old',?,?,?,'unchanged-review-digest')`)
      .run(JSON.stringify({ source_declaration_snapshot: snapshot }), NOW, NOW, NOW);
    getDb().prepare(`INSERT INTO agent_connect_attempts(id,request_uri,polling_code_hash,status,approval_url,token_url,created_at,expires_at_ms,grant_id,grant_json,response_json)
      VALUES('attempt-fixture','urn:fixture:request','unchanged-poll-hash','approved','https://client.example/approve',
        'https://client.example/token',?,2000000000000,'grant-old',?,?)`)
      .run(NOW, old, '{"extra":12345678901234567890,"grant":' + old + '}');
    closeDb();

    initDb(path);
    const migrated = ledger();
    assert.deepEqual(migrated, { status: "complete", changed_rows: 2, attempt_count: 1 });
    assert.equal(readGrant("grant-old"), expected);
    const missing = JSON.parse(readGrant("grant-without-evidence")) as { streams: { required_fields: string[] }[] };
    assert.deepEqual(missing.streams[0]?.required_fields, []);
    assert.deepEqual(getDb().prepare("SELECT grant_json,response_json,polling_code_hash FROM agent_connect_attempts WHERE id='attempt-fixture'").get(), {
      grant_json: expected,
      response_json: '{"extra":12345678901234567890,"grant":' + expected + '}',
      polling_code_hash: "unchanged-poll-hash",
    });
    assert.deepEqual(getDb().prepare("SELECT approval_review_digest FROM pending_consents WHERE device_code='device-fixture'").get(), {
      approval_review_digest: "unchanged-review-digest",
    });
    closeDb();

    initDb(path);
    assert.equal(readGrant("grant-old"), expected);
    assert.deepEqual(ledger(), migrated);
    getDb().prepare("UPDATE grants SET grant_digest = NULL, grant_json=? WHERE grant_id='grant-old'").run(old);
    closeDb();

    initDb(path);
    assert.equal(readGrant("grant-old"), old);
    assert.deepEqual(ledger(), migrated);
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PostgreSQL upgrades grants and their replay copies once using the issued consent snapshot", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  assert.ok(configuredPostgresTestUrl);
  const databaseName = `pdpp_test_required_fields_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`;
  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: configuredPostgresTestUrl, databaseName, templateName: null },
    async (databaseUrl) => {
      const grant = (id: string) => ({ ...base, grant_id: id, streams: [STREAM] });
      const upgraded = (id: string, required: string[]) => ({
        ...grant(id),
        streams: [{ ...STREAM, required_fields: required }],
      });
      const stored = async () =>
        (await postgresQuery<{ grant_json: unknown }>("SELECT grant_json FROM grants ORDER BY grant_id")).rows.map((row) => row.grant_json);
      const ledger = async () =>
        (await postgresQuery("SELECT status, changed_rows::int AS changed_rows FROM storage_migration_ledger WHERE migration_id=$1", [
          GRANT_REQUIRED_FIELDS_MIGRATION_ID,
        ])).rows;
      initDb(":memory:");
      try {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        assert.deepEqual(await ledger(), [{ changed_rows: 0, status: "complete" }]);
        await postgresQuery("DELETE FROM storage_migration_ledger WHERE migration_id=$1", [GRANT_REQUIRED_FIELDS_MIGRATION_ID]);
        for (const id of ["a-old", "b-without-evidence"]) {
          await postgresQuery(
            `INSERT INTO grants(grant_id,subject_id,client_id,grant_json,access_mode,issued_at)
             VALUES($1,'owner-fixture','client-fixture',$2::jsonb,'continuous',$3)`,
            [id, JSON.stringify(grant(id)), NOW]
          );
        }
        await postgresQuery(
          `INSERT INTO pending_consents(device_code,user_code,params_json,status,subject_id,grant_id,created_at,expires_at,approved_at)
           VALUES('device-fixture','user-fixture',$1,'approved','owner-fixture','a-old',$2,$2,$2)`,
          [JSON.stringify({ source_declaration_snapshot: snapshot }), NOW]
        );
        await postgresQuery(
          `INSERT INTO agent_connect_attempts(id,request_uri,polling_code_hash,status,approval_url,token_url,created_at,expires_at_ms,grant_id,grant_json,response_json)
           VALUES('attempt-fixture','urn:fixture:request','hash','approved','https://client.example/approve',
             'https://client.example/token',$1,2000000000000,'a-old',$2::jsonb,$3)`,
          [NOW, JSON.stringify(grant("a-old")), JSON.stringify({ grant: grant("a-old"), token_type: "Bearer" })]
        );
        await bootstrapPostgresSchema();
        assert.deepEqual(await stored(), [upgraded("a-old", ["id"]), upgraded("b-without-evidence", [])]);
        assert.deepEqual(await ledger(), [{ changed_rows: 2, status: "complete" }]);
        const attempt = (await postgresQuery<{ grant_json: unknown; response_json: string }>(
          "SELECT grant_json, response_json FROM agent_connect_attempts"
        )).rows[0];
        assert.deepEqual(attempt?.grant_json, upgraded("a-old", ["id"]));
        assert.deepEqual(JSON.parse(attempt?.response_json ?? "{}"), { grant: upgraded("a-old", ["id"]), token_type: "Bearer" });

        await postgresQuery("UPDATE grants SET grant_digest = NULL, grant_json=$1::jsonb WHERE grant_id='a-old'", [JSON.stringify(grant("a-old"))]);
        await bootstrapPostgresSchema();
        assert.deepEqual((await stored())[0], grant("a-old"), "a member lost after the upgrade is damage and stays visible");
      } finally {
        await closePostgresStorage();
        closeDb();
      }
    }
  );
});
