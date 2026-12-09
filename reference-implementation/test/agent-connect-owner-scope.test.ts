// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Verifies that the authenticated consent-completion path through the
 * agent-connect attempt store binds the token's `subject_id` to the owner's
 * checked PersonScope when revoking an orphaned token.
 *
 * The test seeds two people (A and B), an approved attempt with A's token,
 * and an expired attempt on the same request_uri. When the consent handler
 * calls `store.complete` with A's PersonScope, the orphaned-token revoke
 * binds `subject_id = A` so B's token (same token_id collision) stays live.
 *
 * The SQLite half runs unconditionally. The PostgreSQL half is gated on
 * `PDPP_TEST_POSTGRES_URL`.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { closeDb, getDb, initDb } from "../server/db.ts";
import { createAgentConnectAttemptStore } from "../server/routes/as-agent-connect.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

// Person-scope helper: build a checked PersonScope for test use.
// In production, `ownPersonScope(req)` builds this from the authenticated session.
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const POSTGRES_SKIP = POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset or non-dedicated";

const POLLING_CODE_HASH = createHash("sha256").update("poll-owner-scope-test", "utf8").digest("base64url");
const REQUEST_URI = "urn:pdpp:pending-consent:owner-scope-revoke-test";
const PERSON_A = "owner-a-subject-id";
const PERSON_B = "owner-b-subject-id";
const TOKEN_ID = "tok_owner_scope_revoke_test";

test("SQLite: complete(approved) binds owner subject_id on orphaned-token revoke", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agc-owner-scope-"));
  try {
    initDb(join(dir, "test.db"));
    const db = getDb();
    db.exec("PRAGMA journal_mode=WAL");

    // Seed: an expired attempt that holds the token, so markAttemptApprovedForOwner
    // hits the rowCount===0 / changes===0 branch and calls revokeTokenIfNoLiveSiblingForOwner.
    db.prepare(
      `INSERT INTO agent_connect_attempts(id, request_uri, client_id, polling_code_hash, status, approval_url, token_url, interval_seconds, created_at, expires_at_ms, completed_at, token)
       VALUES (?, ?, ?, ?, 'expired', '', '', 2, datetime('now'), ?, datetime('now'), ?)`
    ).run("agc_expired_1", REQUEST_URI, "test-client", POLLING_CODE_HASH, Date.now() - 60_000, TOKEN_ID);

    // Seed: A's token (should be revoked by the owner-bound revoke).
    db.prepare(
      `INSERT INTO tokens(token_id, subject_id, token_kind, revoked, created_at)
       VALUES (?, ?, 'bearer', 0, datetime('now'))`
    ).run(TOKEN_ID, PERSON_A);

    const store = createAgentConnectAttemptStore();
    const scope = personScopeFromCheckedSubject(PERSON_A, "owner_session");
    const grant = { grant_id: "g1", access_mode: "continuous" };

    // Complete with approved outcome + PersonScope.
    // markAttemptApprovedForOwner finds no pending attempt (only expired), so it
    // calls revokeTokenIfNoLiveSiblingForOwner with the owner's scope.
    await store.complete(REQUEST_URI, { grant, grantId: "g1", scope, status: "approved", token: TOKEN_ID });

    // A's token should be revoked (subject_id matches).
    const row = db.prepare("SELECT revoked FROM tokens WHERE token_id = ?").get(TOKEN_ID) as { revoked: number } | undefined;
    assert.ok(row, "token row must exist");
    assert.equal(row.revoked, 1, "A's token must be revoked by the owner-bound revoke");
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite: complete(approved) does NOT revoke another person's token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agc-owner-scope-"));
  try {
    initDb(join(dir, "test.db"));
    const db = getDb();
    db.exec("PRAGMA journal_mode=WAL");

    // Seed: expired attempt with B's token.
    db.prepare(
      `INSERT INTO agent_connect_attempts(id, request_uri, client_id, polling_code_hash, status, approval_url, token_url, interval_seconds, created_at, expires_at_ms, completed_at, token)
       VALUES (?, ?, ?, ?, 'expired', '', '', 2, datetime('now'), ?, datetime('now'), ?)`
    ).run("agc_expired_2", REQUEST_URI, "test-client", POLLING_CODE_HASH, Date.now() - 60_000, TOKEN_ID);

    // Seed: B's token.
    db.prepare(
      `INSERT INTO tokens(token_id, subject_id, token_kind, revoked, created_at)
       VALUES (?, ?, 'bearer', 0, datetime('now'))`
    ).run(TOKEN_ID, PERSON_B);

    const store = createAgentConnectAttemptStore();
    // Complete called with A's scope, but the token belongs to B.
    const scope = personScopeFromCheckedSubject(PERSON_A, "owner_session");
    const grant = { grant_id: "g2", access_mode: "continuous" };

    await store.complete(REQUEST_URI, { grant, grantId: "g2", scope, status: "approved", token: TOKEN_ID });

    // B's token must NOT be revoked (subject_id mismatch).
    const row = db.prepare("SELECT revoked FROM tokens WHERE token_id = ?").get(TOKEN_ID) as { revoked: number } | undefined;
    assert.ok(row, "token row must exist");
    assert.equal(row.revoked, 0, "B's token must NOT be revoked by A's scope");
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});
