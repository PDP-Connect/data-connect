// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { accessTokenIdOf } from "../lib/access-token-id.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { introspect } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { lifecycleCredentialDigest } from "../server/stores/grant-lifecycle-credentials.ts";
import { lookupGrantLifecycleByCredentialDigest } from "../server/stores/grant-lifecycle-storage.ts";
import {
  LIFECYCLE_RECOVERY_TYPE,
  parseLifecycleRecoveryAuthorizationDetails,
  redeemApprovedLifecycleRecoveryCode,
  storeApprovedLifecycleRecoveryCode,
} from "../server/stores/lifecycle-recovery.ts";
import { readLifecycleRecoveryReview, renderLifecycleRecoveryDisclosure } from "../server/stores/lifecycle-recovery-review.ts";
import { base64UrlSha256 } from "../server/oauth-substrate/primitives.ts";
import { personScopeFromOwnerSession } from "../server/person-scope.ts";

test("recovery selection is separate from ordinary or mixed authorization requests", () => {
  const recovery = { type: LIFECYCLE_RECOVERY_TYPE, grant_ids: ["grant-a", "grant-b"] };
  assert.deepEqual(parseLifecycleRecoveryAuthorizationDetails([recovery]), { kind: "recovery", grantIds: ["grant-a", "grant-b"] });
  for (const details of [
    recovery,
    [recovery, { type: "https://pdpp.dev/data-access" }],
    [recovery, recovery],
    [{ ...recovery, grant_ids: [] }],
    [{ ...recovery, grant_ids: ["grant-a", "grant-a"] }],
    [{ ...recovery, grant_ids: ["grant-a", " "] }],
    [{ ...recovery, processing_permissions: ["not-recovery"] }],
  ]) {
    assert.deepEqual(parseLifecycleRecoveryAuthorizationDetails(details), { kind: "invalid_authorization_details" });
  }
  assert.equal(parseLifecycleRecoveryAuthorizationDetails([recovery], "read").kind, "invalid_authorization_details");
  assert.equal(parseLifecycleRecoveryAuthorizationDetails([{ type: "https://pdpp.dev/data-access" }]).kind, "not-recovery");
});

test("frozen recovery review covers only own issued grants; durable redemption creates only lifecycle authority", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-recovery-"));
  const path = join(dir, "recovery.db");
  const issuedAt = "2026-01-01T00:00:00.000Z";
  const clientId = "fixture-client";
  const redirectUri = "http://127.0.0.1:9876/callback";
  const codeVerifier = "safe-fixture-verifier-value-that-is-more-than-43-characters";
  const expiresFrom = 1_800_000_000_000;
  const makeScope = (sub: string) => personScopeFromOwnerSession({ ownerSession: { sub } }, undefined);
  try {
    initDb(path);
    const insert = getDb().prepare(
      "INSERT INTO grants (grant_id, subject_id, client_id, grant_json, access_mode, issued_at, status) VALUES (?, ?, ?, ?, 'continuous', ?, 'revoked')"
    );
    for (const [id, owner, client] of [
      ["grant-a", "owner-a", clientId],
      ["grant-b", "owner-a", clientId],
      ["foreign-owner", "owner-b", clientId],
      ["foreign-client", "owner-a", "other-client"],
    ]) {
      insert.run(id, owner, client, JSON.stringify({
        grant_id: id, subject: { id: owner }, client: { client_id: client },
        issued_at: issuedAt, source: { id: "https://fixture.invalid/source" },
        purpose_code: "https://pdpp.dev/purpose/personalization", purpose_description: "<fixture purpose>",
      }), issuedAt);
    }
    const review = await readLifecycleRecoveryReview(makeScope("owner-a"), clientId, ["grant-b", "grant-a"]);
    assert.ok(review);
    assert.deepEqual(review.grants.map((grant) => grant.grantId), ["grant-b", "grant-a"]);
    for (const invalid of ["foreign-owner", "foreign-client", "missing"]) {
      assert.equal(await readLifecycleRecoveryReview(makeScope("owner-a"), clientId, ["grant-a", invalid]), undefined);
    }
    const disclosure = renderLifecycleRecoveryDisclosure(review, {
      escapeHtml: (s: unknown) => String(s).replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
      renderPageIntro: ({ title }) => `<h1>${title}</h1>`,
      renderSurface: ({ children }) => children,
    });
    assert.match(disclosure, /&lt;fixture purpose&gt;/u);
    assert.match(disclosure, /gives no read or processing authority/u);
    assert.doesNotMatch(disclosure, /<form|<fixture purpose>/u);

    const code = await storeApprovedLifecycleRecoveryCode(review, redirectUri, base64UrlSha256(codeVerifier), expiresFrom);
    const expired = await storeApprovedLifecycleRecoveryCode(review, redirectUri, base64UrlSha256(codeVerifier), expiresFrom - 300_000);
    closeDb();
    initDb(path);
    const request = { code, clientId, redirectUri, codeVerifier };
    for (const mismatch of [
      { ...request, code: expired },
      { ...request, clientId: "other-client" },
      { ...request, redirectUri: "http://127.0.0.1:9876/other" },
      { ...request, codeVerifier: codeVerifier + "-other" },
    ]) {
      assert.equal(await redeemApprovedLifecycleRecoveryCode(mismatch, expiresFrom), null);
    }
    const redemptions = await Promise.all([redeemApprovedLifecycleRecoveryCode(request, expiresFrom), redeemApprovedLifecycleRecoveryCode(request, expiresFrom)]);
    assert.equal(redemptions.filter(Boolean).length, 1);
    const reply = redemptions.find(Boolean);
    assert.ok(reply);
    assert.deepEqual(reply.authorization_details, [{ type: LIFECYCLE_RECOVERY_TYPE, grant_ids: ["grant-b", "grant-a"] }]);
    assert.equal(Object.hasOwn(reply, "refresh_token"), false);
    assert.equal((await introspect(reply.access_token)).active, false);
    const binding = await lookupGrantLifecycleByCredentialDigest(lifecycleCredentialDigest(reply.access_token));
    assert.equal(binding?.tokenKind, "recovery_token");
    assert.deepEqual(binding?.grants.map((grant) => grant.grantId), ["grant-a", "grant-b"]);
    assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM tokens WHERE token_id = ?").get<{ n: number }>(accessTokenIdOf(reply.access_token as string))?.n, 0);
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});
