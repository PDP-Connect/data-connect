// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { endAppAccess } from "../server/auth.ts";
import { grantLifecycleDependencies } from "../server/stores/grant-lifecycle-operation.ts";
import { disableCompromisedLifecycleCredential, lookupGrantLifecycleByCredentialDigest, readOwnerGrantLifecycles } from "../server/stores/grant-lifecycle-storage.ts";
import { scopeFor } from "./helpers/scope-for.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery, withPostgresTransaction } from "../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const url = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
test("PostgreSQL serializes equal retained reports for one instruction", { skip: url ? false : "PDPP_TEST_POSTGRES_URL unset" }, async (t) => {
  assert.ok(url);
  const grant = `retained-grant-${randomUUID()}`;
  const instruction = `retained-instruction-${randomUUID()}`;
  await initPostgresStorage({ backend: "postgres", databaseUrl: url });
  try {
    let now = Date.parse("2026-01-05T00:00:00.000Z");
    t.mock.method(Date, "now", () => now);
    await postgresQuery(`INSERT INTO pdpp_lifecycle_grants
      (grant_id, subject_id, client_id, ended_at, ending, instruction_id, accepted_at, effective_at)
      VALUES ($1, 'owner-a', 'client-a', '2026-01-02T00:00:00Z', 'revoked', $2,
        '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')`, [grant, instruction]);
    const { assessOrdered } = grantLifecycleDependencies({
      authenticateConfidentialClient: async () => "client-a",
      clientMustAuthenticate: async () => true,
      onGrantEnded: async () => assert.fail("a report must not end a grant"),
    });
    const client = { kind: "confidential", clientId: "client-a" } as const;
    const report = {
      kind: "retained", instructionId: instruction,
      reportedAt: "2026-01-03T00:00:00Z", retainedUntil: "unknown",
      retentionScope: "fixture scope",
    } as const;
    const [first, concurrent] = await Promise.all([
      assessOrdered([grant], report, client, now),
      assessOrdered([grant], { ...report }, client, now),
    ]);
    assert.ok("grants" in first);
    assert.deepEqual(concurrent, first);
    now += 2000;
    assert.deepEqual(await assessOrdered([grant], report, client, now), first);
    const owner = await readOwnerGrantLifecycles([grant], scopeFor("owner-a"));
    assert.equal(owner.get(grant)?.erasure?.exceptions.length, 1);
  } finally {
    await postgresQuery("DELETE FROM pdpp_lifecycle_retained_reports WHERE instruction_id = $1", [instruction]);
    await postgresQuery("DELETE FROM pdpp_lifecycle_grants WHERE grant_id = $1", [grant]);
    await closePostgresStorage();
  }
});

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
    const seen = (await readOwnerGrantLifecycles([grant, "no-record"], scopeFor("owner-a"))).get(grant);
    assert.equal(seen?.erasure?.latest_stage, "exception_reported");
    assert.deepEqual(seen.erasure.exceptions, [{
      reported_at: "2026-01-02T00:00:00Z", received_at: "2026-01-03T00:00:00Z", retained_until: { kind: "unknown" },
      retention_basis: null, retention_scope: null,
    }]);
    assert.equal((await readOwnerGrantLifecycles([grant], scopeFor("owner-b"))).size, 0);
    assert.equal(await disableCompromisedLifecycleCredential(digest, scopeFor("owner-b"), "client-a"), false);
    const before = await lookupGrantLifecycleByCredentialDigest(digest);
    assert.ok(before);
    assert.equal(await disableCompromisedLifecycleCredential(digest, scopeFor("owner-a"), "client-a"), true);
    const after = await lookupGrantLifecycleByCredentialDigest(digest);
    assert.ok(after?.disabledAt);
    assert.deepEqual(after.grants, before.grants);
    assert.equal(await disableCompromisedLifecycleCredential(digest, scopeFor("owner-a"), "client-a"), true);
    assert.equal((await lookupGrantLifecycleByCredentialDigest(digest))?.disabledAt, after.disabledAt);
  } finally {
    await postgresQuery("DELETE FROM pdpp_lifecycle_credential_grants WHERE token_digest = $1", [digest]);
    await postgresQuery("DELETE FROM pdpp_lifecycle_credentials WHERE token_digest = $1", [digest]);
    await postgresQuery("DELETE FROM pdpp_lifecycle_retained_reports WHERE instruction_id = $1", [instruction]);
    await postgresQuery("DELETE FROM pdpp_lifecycle_grants WHERE grant_id = $1", [grant]);
    await closePostgresStorage();
  }
});
test("PostgreSQL records the first ending atomically with grant revocation", { skip: url ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  assert.ok(url);
  const prefix = `lifecycle-end-${randomUUID()}`;
  const live = `${prefix}-live`, expired = `${prefix}-expired`, legacy = `${prefix}-legacy`, rollback = `${prefix}-rollback`;
  const ids = [live, expired, legacy, rollback];
  const past = "2021-01-01T00:00:00Z";
  await initPostgresStorage({ backend: "postgres", databaseUrl: url });
  try {
    for (const id of ids) {
      await postgresQuery(`INSERT INTO grants (grant_id, subject_id, client_id, grant_json, access_mode, issued_at, expires_at, status)
        VALUES ($1, 'owner-a', 'client-a', '{}'::jsonb, 'continuous', '2020-01-01T00:00:00Z', $2, $3)`,
        [id, id === expired ? past : null, id === legacy ? "revoked" : "active"]);
    }
    const end = "UPDATE grants SET status = 'revoked' WHERE grant_id = $1";
    const history = (id: string) => postgresQuery<{ ending: string; ended_at: string }>(
      "SELECT ending, ended_at FROM pdpp_lifecycle_grants WHERE grant_id = $1", [id]);
    await postgresQuery(end, [live]);
    const first = (await history(live)).rows[0];
    assert.equal(first?.ending, "revoked");
    assert.ok(first && Number.isFinite(Date.parse(first.ended_at)));
    await postgresQuery(end, [live]);
    assert.deepEqual((await history(live)).rows, [first]);
    await postgresQuery(end, [expired]);
    assert.deepEqual((await history(expired)).rows, [{ ending: "expired", ended_at: past }]);
    await postgresQuery(end, [legacy]);
    assert.deepEqual((await history(legacy)).rows, []);
    await assert.rejects(withPostgresTransaction(async (client) => {
      await client.query(end, [rollback]);
      throw new Error("fixture rollback");
    }), /fixture rollback/u);
    assert.deepEqual((await history(rollback)).rows, []);
    const row = await postgresQuery("SELECT status FROM grants WHERE grant_id = $1", [rollback]);
    assert.deepEqual(row.rows, [{ status: "active" }]);
  } finally {
    await postgresQuery("DELETE FROM grants WHERE grant_id = ANY($1::text[])", [ids]);
    await postgresQuery("DELETE FROM pdpp_lifecycle_grants WHERE grant_id = ANY($1::text[])", [ids]);
    await closePostgresStorage();
  }
});

test("PostgreSQL saves a delete request for a permission that ended before this history was kept", { skip: url ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  assert.ok(url);
  const prefix = `lifecycle-old-${randomUUID()}`;
  const [kept, unseen, live] = [`${prefix}-kept`, `${prefix}-unseen`, `${prefix}-live`];
  const ids = [kept, unseen, live];
  await initPostgresStorage({ backend: "postgres", databaseUrl: url });
  try {
    for (const id of ids) {
      await postgresQuery(`INSERT INTO grants (grant_id, subject_id, client_id, grant_json, access_mode, issued_at, status)
        VALUES ($1, 'owner-a', 'client-a', '{}'::jsonb, 'continuous', '2020-01-01T00:00:00Z', $2)`, [id, id === live ? "active" : "revoked"]);
    }
    const owner = scopeFor("owner-a");
    await endAppAccess(owner, { grantIds: [kept], packageIds: [] }, { endedBy: "owner", ownerKeepGrantIds: [kept] });
    assert.equal((await readOwnerGrantLifecycles(ids, owner)).get(kept)?.disposition, "keep");
    const choice = { endedBy: "owner" as const, ownerErasureSubjectId: "owner-a", ownerErasureGrantIds: [kept, unseen] };
    await endAppAccess(owner, { grantIds: ids, packageIds: [] }, choice);
    const saved = await readOwnerGrantLifecycles(ids, owner);
    assert.equal(saved.get(live)?.read_state, "revoked");
    for (const id of [kept, unseen]) {
      const row = saved.get(id);
      assert.deepEqual([row?.read_state, row?.ended_at, row?.disposition], ["unknown", null, "delete"]);
      assert.ok(row?.erasure?.effective_at);
    }
    await endAppAccess(owner, { grantIds: ids, packageIds: [] }, choice);
    assert.equal((await readOwnerGrantLifecycles(ids, owner)).get(kept)?.erasure?.instruction_id, saved.get(kept)?.erasure?.instruction_id);
  } finally {
    await postgresQuery("DELETE FROM grants WHERE grant_id = ANY($1::text[])", [ids]);
    await postgresQuery("DELETE FROM pdpp_lifecycle_grants WHERE grant_id = ANY($1::text[])", [ids]);
    await closePostgresStorage();
  }
});
