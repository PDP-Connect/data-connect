// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

import { startPeopleWorld } from "./helpers/people/world.ts";

test("a member can deny their own request without changing another person's pending decision", async (t) => {
  const world = await startPeopleWorld();
  t.after(() => world.close());
  const { A, B } = world.people;
  const aCallback = "https://localhost:1455/first-callback";
  const bCallback = "https://localhost:1455/second-callback";
  const bState = "member-request";
  const registration = await fetch(`${world.asUrl}/oauth/register`, {
    body: JSON.stringify({
      application_type: "web",
      client_name: "Consent rejection fixture",
      grant_types: ["authorization_code"],
      redirect_uris: [aCallback, bCallback],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(registration.status, 201);
  const { client_id: clientId } = (await registration.json()) as { client_id: string };
  assert.ok(clientId);

  async function requestConsent(cookie: string, redirectUri: string, state: string): Promise<string> {
    const query = new URLSearchParams({
      client_id: clientId,
      code_challenge: createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url"),
      code_challenge_method: "S256",
      redirect_uri: redirectUri,
      response_type: "code",
      state,
    });
    const response = await fetch(`${world.asUrl}/oauth/authorize?${query}`, {
      headers: { Cookie: cookie },
      redirect: "manual",
    });
    assert.equal(response.status, 302);
    const location = response.headers.get("location");
    assert.ok(location);
    const challenge = new URL(location, world.asUrl).searchParams.get("challenge");
    assert.ok(challenge);
    return challenge;
  }

  async function assertChallenge(cookie: string, challenge: string, status: number): Promise<void> {
    const response = await fetch(`${world.asUrl}/oauth/authorize/consent-challenges/${challenge}`, {
      headers: { Accept: "application/json", Cookie: cookie },
    });
    assert.equal(response.status, status);
    await response.arrayBuffer();
  }

  const [aChallenge, bChallenge] = await Promise.all([
    requestConsent(A.sessionCookie, aCallback, "other-request"),
    requestConsent(B.sessionCookie, bCallback, bState),
  ]);
  assert.notEqual(aChallenge, bChallenge);
  await Promise.all([
    assertChallenge(A.sessionCookie, aChallenge, 200),
    assertChallenge(B.sessionCookie, bChallenge, 200),
  ]);

  const rejected = await fetch(`${world.asUrl}/oauth/authorize/consent-challenges/${bChallenge}/reject`, {
    body: "{}",
    headers: { "Content-Type": "application/json", Cookie: B.sessionCookie },
    method: "POST",
    redirect: "manual",
  });
  assert.equal(rejected.status, 200);
  const result = (await rejected.json()) as { redirect_url: string };
  const callback = new URL(result.redirect_url);
  assert.equal(callback.origin + callback.pathname, bCallback);
  assert.equal(callback.searchParams.get("error"), "access_denied");
  assert.equal(callback.searchParams.get("state"), bState);
  assert.equal(callback.searchParams.has("code"), false);
  await Promise.all([
    assertChallenge(A.sessionCookie, aChallenge, 200),
    assertChallenge(B.sessionCookie, bChallenge, 404),
  ]);
});
