// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Core section 7, lifecycle durability: the server keeps an erasure instruction, and what the app needs to ask about it, until
// the app's duty is resolved. Removing a person deletes their data after the retention period. An app that was told to delete
// its copy before that, and asks only afterwards, must still get the instruction. That holds too for an app whose tokens
// the server has no lifecycle record of yet, as for one issued before the server kept them: here a second app of the
// same person, with an access token and a refresh token.

import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createBrowserProfilePurger } from "../server/browser-profile-purge.ts";
import { approveGrant, getPendingConsent, initiateGrant, parsePendingConsentRequestUri, registerDynamicClient } from "../server/auth.ts";
import { sweepExpiredPeople } from "../server/index.ts";
import { hashOAuthRefreshToken } from "../server/oauth-substrate/primitives.ts";
import { createPeopleStore, PERSON_REMOVAL_RETENTION_SECONDS, sqlAll } from "../server/stores/people-store.ts";
import { gmailManifest, type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
before(async () => { world = await startPeopleWorld({ appManagedPassword: true }); });
after(async () => { await world?.close(); });

/** Another app B approves over their own connection, with its access token. */
async function approveSecondApp(): Promise<{ accessToken: string; clientId: string; grantId: string }> {
  const { B } = world.people;
  const clientId = (await registerDynamicClient({ client_name: "Older app", token_endpoint_auth_method: "none" }))
    .client_id as string;
  const init = await initiateGrant(
    {
      authorization_details: [{
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "older app",
        source: { id: gmailManifest().source.id, kind: "connector" },
        streams: [{ fields: ["id", "received_at", "subject"], instance_ids: [B.connectionId], name: "messages" }],
        type: "https://pdpp.dev/data-access",
      }],
      client_id: clientId,
    },
    { issuerBase: world.asUrl },
  );
  const code = parsePendingConsentRequestUri(init.request_uri);
  assert.ok(code);
  const review = await getPendingConsent(code, { finalizeReview: true, subjectId: B.subject });
  const approved = await approveGrant(code, B.subject, { approval_review_revision: review?.reviewRevision });
  const grantId = (approved.grant as { grant_id?: string }).grant_id;
  assert.ok(grantId && typeof approved.token === "string");
  return { accessToken: approved.token, clientId, grantId };
}

test("an app still learns that it must delete its copy after the person's data is gone", async () => {
  const { A, B } = world.people;
  const ask = async (person: typeof A) => {
    const response = await fetch(new URL("/oauth/grant-lifecycle", world.asUrl), {
      body: new URLSearchParams({ grant_id: person.app.grantId, token: person.app.accessToken }),
      method: "POST",
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return { entry: JSON.parse(text).grants[0], text };
  };
  const revoked = await fetch(new URL(`/grants/${B.app.grantId}/revoke`, world.asUrl), {
    body: JSON.stringify({ pdpp_disposition: "delete" }),
    headers: { Authorization: `Bearer ${B.ownerToken}`, "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(revoked.status, 200, await revoked.text());
  const before = (await ask(B)).entry;
  assert.equal(before.held_data, "erase");

  // A second app of B's whose tokens have no record when B is removed.
  const older = await approveSecondApp();
  const unrecorded = async (token: string) => {
    const response = await fetch(new URL("/oauth/grant-lifecycle", world.asUrl), {
      body: new URLSearchParams({ grant_id: older.grantId, token }),
      method: "POST",
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text).grants[0];
  };
  const olderRevoked = await fetch(new URL(`/grants/${older.grantId}/revoke`, world.asUrl), {
    body: JSON.stringify({ pdpp_disposition: "delete" }),
    headers: { Authorization: `Bearer ${B.ownerToken}`, "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(olderRevoked.status, 200, await olderRevoked.text());
  const refreshToken = "people-purge-test-refresh-token";
  await sqlAll(
    `INSERT INTO oauth_refresh_tokens (refresh_token_hash, family_id, generation, client_id, grant_id, subject_id, status, created_at)
     VALUES (?, 'people-purge-family', 0, ?, ?, ?, 'revoked', ?) RETURNING grant_id`,
    [hashOAuthRefreshToken(refreshToken), older.clientId, older.grantId, B.subject, new Date().toISOString()],
  );
  await sqlAll("DELETE FROM pdpp_lifecycle_credential_grants WHERE grant_id = ? RETURNING grant_id", [older.grantId]);
  await sqlAll("DELETE FROM pdpp_lifecycle_credentials WHERE client_id = ? RETURNING client_id", [older.clientId]);

  const person = await createPeopleStore().findBySubject(B.subject);
  assert.ok(person);
  const removed = await fetch(new URL(`/owner/people/${person.personId}/access`, world.asUrl), {
    body: JSON.stringify({ action: "remove" }),
    headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: A.sessionCookie },
    method: "POST",
  });
  assert.equal(removed.status, 204, await removed.text());
  const now = Math.floor(Date.now() / 1000);
  await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [now - PERSON_REMOVAL_RETENTION_SECONDS, B.subject]);
  await sweepExpiredPeople({
    importBaseDir: join(tmpdir(), "unused-people-purge-uploads"),
    now,
    purgeBrowserProfile: createBrowserProfilePurger({ env: { PDPP_BROWSER_PROFILE_ROOT: "/nonexistent-people-purge-test-profiles" } }),
  });
  assert.deepEqual(await sqlAll("SELECT grant_id FROM grants WHERE grant_id = ?", [B.app.grantId]), [], "the person's data is gone");

  const { entry, text } = await ask(B);
  assert.deepEqual(entry.erasure, before.erasure);
  assert.deepEqual([entry.read_state, entry.held_data, entry.ended_at], ["revoked", "erase", before.ended_at]);
  assert.ok(!text.includes(B.recordKey), "the answer holds none of the deleted data");
  for (const token of [older.accessToken, refreshToken]) {
    assert.equal((await unrecorded(token)).held_data, "erase");
  }
  assert.equal((await ask(A)).entry.held_data, "permitted");
});
