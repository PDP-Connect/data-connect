// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// The console ends a package, or one source inside it, by naming grant ids to the access-endings operation. These
// checks hold that the package's own credential ends exactly when nothing in the package can still be read.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { endOwnerAccess } from "../operations/as-owner-endings/index.ts";
import { endAppAccess, seedPreRegisteredClients } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { ownerEndingDependencies } from "../server/owner-ending-host.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { listOwnerGrantsForEnding } from "../server/stores/owner-ending-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { scopeFor } from "./helpers/scope-for.ts";

type Query = (sql: string, values: (string | null)[]) => Promise<Record<string, unknown>[]>;

const ISSUED = "2025-01-01T00:00:00.000Z";
const OWNER = "package-ending-owner";
const CLIENT = "package-ending-client";
const owner = scopeFor(OWNER);

async function seedPackage(query: Query, name: string) {
  const packageId = `${name}-package`;
  const grantIds = [`${name}-one`, `${name}-two`];
  await query(
    "INSERT INTO grant_packages(package_id,subject_id,client_id,package_json,created_at,approved_at,status) VALUES(?,?,?,'{}',?,?,'active')",
    [packageId, OWNER, CLIENT, ISSUED, ISSUED],
  );
  for (const grantId of grantIds) {
    const source = { kind: "connector", id: `https://sources.example/${grantId}` };
    await query(
      "INSERT INTO grants(grant_id,subject_id,client_id,grant_json,storage_binding_json,access_mode,status,issued_at) VALUES(?,?,?,?,?,'continuous','active',?)",
      [grantId, OWNER, CLIENT, JSON.stringify({
        version: "0.1.0", grant_id: grantId, subject: { id: OWNER }, client: { client_id: CLIENT },
        access_mode: "continuous", issued_at: ISSUED, purpose_code: "https://pdpp.dev/purpose/personalization",
        source, source_declaration: { version: "1" },
        streams: [{ name: "records", instance_ids: ["fixture"], fields: ["id"] }],
      }), JSON.stringify({ connector_id: "fixture" }), ISSUED],
    );
    await query(
      "INSERT INTO grant_package_members(package_id,grant_id,token_id,source_json,added_at,status) VALUES(?,?,?,?,?,'active')",
      [packageId, grantId, `token-${grantId}`, JSON.stringify(source), ISSUED],
    );
  }
  await query(
    "INSERT INTO tokens(token_id,grant_id,package_id,subject_id,client_id,token_kind,created_at) VALUES(?,NULL,?,?,?,'mcp_package',?)",
    [`${name}-credential`, packageId, OWNER, CLIENT, ISSUED],
  );
  return { grantIds, packageId };
}

async function end(grantIds: readonly string[], dispositions: Record<string, unknown>) {
  return await endOwnerAccess(
    { action: "revoke", grant_ids: grantIds, dispositions },
    ownerEndingDependencies(
      {
        listOwnerGrants: listOwnerGrantsForEnding,
        endAccess: endAppAccess,
        applyRevokeSideEffects: async () => undefined,
        warn: (error) => assert.fail(String(error)),
      },
      owner,
    ),
  );
}

async function state(query: Query, packageId: string) {
  const [pkg] = await query("SELECT status FROM grant_packages WHERE package_id = ?", [packageId]);
  const [token] = await query("SELECT revoked FROM tokens WHERE package_id = ? AND token_kind = 'mcp_package'", [packageId]);
  return { package: pkg?.status, credentialRevoked: Boolean(token?.revoked) };
}

const ENDED = { package: "revoked", credentialRevoked: true };
const LIVE = { package: "active", credentialRevoked: false };

async function check(query: Query) {
  await seedPreRegisteredClients([
    { client_id: CLIENT, metadata: { client_name: "Package app", token_endpoint_auth_method: "none" } },
  ]);

  const whole = await seedPackage(query, "whole");
  await assert.rejects(end(whole.grantIds, { "whole-one": "keep" }), /Missing: whole-two/);
  assert.deepEqual(await state(query, whole.packageId), LIVE);
  await end(whole.grantIds, { "whole-one": "keep", "whole-two": "delete" });
  assert.deepEqual(await state(query, whole.packageId), ENDED, "every member named");

  const part = await seedPackage(query, "part");
  await end(["part-one"], { "part-one": "keep" });
  assert.deepEqual(await state(query, part.packageId), LIVE, "one source of two keeps the credential");
  await end(["part-two"], { "part-two": "keep" });
  assert.deepEqual(await state(query, part.packageId), ENDED, "the last readable member ends the credential");

  const earlier = await seedPackage(query, "earlier");
  await endAppAccess(owner, { grantIds: ["earlier-one"], packageIds: [] }, { endedBy: "owner", ownerKeepGrantIds: "all" });
  await end(earlier.grantIds, { "earlier-two": "delete" });
  assert.deepEqual(await state(query, earlier.packageId), ENDED, "one member had already ended");

  const all = await seedPackage(query, "all");
  await endAppAccess(owner, { grantIds: all.grantIds, packageIds: [] }, { endedBy: "owner", ownerKeepGrantIds: "all" });
  assert.deepEqual(await state(query, all.packageId), LIVE);
  await end(all.grantIds, {});
  assert.deepEqual(await state(query, all.packageId), ENDED, "every member had already ended with an answer");
}

test("SQLite: ending a package by its grant ids ends its credential when nothing in it can be read", async () => {
  initDb();
  try {
    await check(async (sql, values) => {
      const statement = getDb().prepare(sql);
      if (sql.startsWith("SELECT")) return statement.all(...values) as Record<string, unknown>[];
      statement.run(...values);
      return [];
    });
  } finally {
    closeDb();
  }
});

test("Postgres: ending a package by its grant ids ends its credential when nothing in it can be read", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withTemporaryPostgresDatabase(
    {
      connectionString: configuredPostgresTestUrl as string,
      databaseName: `dc_package_ending_${randomUUID().replaceAll("-", "")}`,
      closeConnections: closePostgresStorage,
    },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await check(async (sql, values) => {
        let index = 0;
        return (await postgresQuery(sql.replaceAll("?", () => `$${++index}`), values)).rows as Record<string, unknown>[];
      });
    },
  );
});
