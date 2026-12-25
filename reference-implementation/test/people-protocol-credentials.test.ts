// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test, { after, before } from "node:test";

import { approveOwnerDeviceAuthorization, initiateOwnerDeviceAuthorization } from "../server/auth.ts";
import { basicIntrospectionAuthorization } from "../server/introspection-http.ts";
import { isPostgresStorageBackend } from "../server/postgres-storage.ts";
import { scopeFor } from "./helpers/scope-for.ts";
import { TEST_RS_INTROSPECTION_CREDENTIALS } from "./helpers/introspection-test-credentials.ts";
import { openPersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows } from "./helpers/people/row-fingerprint.ts";
import { gmailManifest, type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

/** A parsed JSON answer, read by field name; the shape differs per route, so the fields stay untyped. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = Record<string, any>;

let world: PeopleWorld;
before(async () => {
  world = await startPeopleWorld();
});
after(async () => {
  await world?.close();
});

const REDIRECT = "https://client.example/callback";

async function send(path: string, init: { body?: unknown; cookie?: string; form?: Record<string, string>; method?: string } = {}) {
  const form = init.form ? new URLSearchParams(init.form).toString() : undefined;
  const response = await fetch(new URL(path, world.asUrl), {
    ...(init.body !== undefined
      ? { body: JSON.stringify(init.body) }
      : form !== undefined
        ? { body: form }
        : {}),
    headers: {
      Accept: "application/json",
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(form !== undefined ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      ...(init.cookie ? { Cookie: init.cookie } : {}),
    },
    method: init.method ?? (init.body !== undefined || form !== undefined ? "POST" : "GET"),
    redirect: "manual",
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // keep text
  }
  return { body: body as Body, headers: response.headers, status: response.status, text };
}


type Who = "A" | "B";

/** The person approves one authorization request; the client gets a code that carries nothing about the person. */
async function approveFor(who: Who, client: { client_id: string }) {
  const cookie = world.people[who].sessionCookie;
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const manifest = gmailManifest();
  const url = new URL("/oauth/authorize", world.asUrl);
  url.searchParams.set("client_id", client.client_id);
  url.searchParams.set("redirect_uri", REDIRECT);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", `state-${who}`);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set(
    "authorization_details",
    JSON.stringify([
      {
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/personal_ai_assistant",
        purpose_description: "Use PDPP data through hosted MCP.",
        source: { id: manifest.source.id, kind: "connector" },
        streams: [{ fields: ["*"], name: "*" }],
        type: "https://pdpp.dev/data-access",
      },
    ]),
  );
  const authorize = await send(url.pathname + url.search, { cookie });
  const requestUri = new URL(authorize.headers.get("location") as string).searchParams.get("request_uri") as string;
  const review = await send("/consent/review", { body: { request_uri: requestUri }, cookie });
  const approve = await send("/consent/approve", {
    body: { approval_review_revision: review.body.approval_review_revision, confirm_reviewed_decision: "1", request_uri: requestUri },
    cookie,
  });
  assert.equal(approve.status, 302, approve.text);
  const code = new URL(approve.headers.get("location") as string).searchParams.get("code") as string;
  return { code, requestUri, verifier };
}

async function registerClient() {
  const client = await send("/oauth/register", {
    body: {
      application_type: "web",
      client_name: "People protocol test client",
      grant_types: ["authorization_code", "refresh_token"],
      redirect_uris: [REDIRECT],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
  });
  assert.equal(client.status, 201, client.text);
  return client.body as { client_id: string };
}

async function exchange(client: { client_id: string }, redeemed: { code: string; verifier: string }) {
  return await send("/oauth/token", {
    form: {
      client_id: client.client_id,
      code: redeemed.code,
      code_verifier: redeemed.verifier,
      grant_type: "authorization_code",
      redirect_uri: REDIRECT,
    },
  });
}

async function introspectToken(token: string) {
  const response = await fetch(new URL("/introspect", world.asUrl), {
    body: JSON.stringify({ token }),
    headers: {
      Authorization: basicIntrospectionAuthorization(TEST_RS_INTROSPECTION_CREDENTIALS),
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  return { body: (await response.json()) as Body, status: response.status };
}

const AUTHORIZATION_CODE_PROOF = "an authorization code, its access token and its refresh token reach only the person who approved it";
const DEVICE_CODE_PROOF = "a device code polled for one person is answered with that person's token and no other's";
const INTROSPECT_PROOF = "introspection answers about the token it is given and names no other person's grant";
const LIFECYCLE_PROOF = "AS POST /oauth/grant-lifecycle";
const REVOCATION_PROOF = "AS POST /oauth/revoke";
const AUTHORIZE_PROOF = "a consent challenge or authorization request made for one person cannot be read or decided by the other";

test(LIFECYCLE_PROOF, async () => {
  const { A, B } = world.people;
  const db = openPersonalDb(world.backend);
  const rowsOfA = async () => await hashPersonRows(db, await readSchema(db), A.subject);
  const client = await registerClient();
  const tokenA = await exchange(client, await approveFor("A", client));
  const tokenB = await exchange(client, await approveFor("B", client));
  const ask = (token: string, grantId: string) =>
    send("/oauth/grant-lifecycle", { cookie: B.sessionCookie, form: { client_id: client.client_id, grant_id: grantId, token } });
  const own = await ask(tokenB.body.access_token, tokenB.body.grant_id);
  assert.equal(own.status, 200, own.text);
  assert.equal(own.body.grants[0].read_state, "active");
  // The same app, holding B's credential, learns nothing about A's grant: the answer is that of a grant that does not exist.
  const beforeA = await rowsOfA();
  const others = await ask(tokenB.body.access_token, tokenA.body.grant_id);
  const unknown = await ask(tokenB.body.access_token, "grant_unknown");
  assert.deepEqual(others.body.grants, [{ error: "invalid_grant", grant_id: tokenA.body.grant_id }]);
  assert.deepEqual(unknown.body.grants, [{ error: "invalid_grant", grant_id: "grant_unknown" }]);
  assert.equal(others.status, unknown.status);
  assert.deepEqual(changedTables(beforeA, await rowsOfA()), [], "none of A's rows changed");
});

const revokeCredential = (form: Record<string, string>, cookie?: string) => send("/oauth/revoke", { ...(cookie ? { cookie } : {}), form });
const refreshWith = (client: { client_id: string }, token: string) =>
  send("/oauth/token", { form: { client_id: client.client_id, grant_type: "refresh_token", refresh_token: token } });

test(REVOCATION_PROOF, async () => {
  const { A, B } = world.people;
  const db = openPersonalDb(world.backend);
  const rowsOfA = async () => await hashPersonRows(db, await readSchema(db), A.subject);
  const client = await registerClient();
  const tokenA = (await exchange(client, await approveFor("A", client))).body;
  const tokenB = (await exchange(client, await approveFor("B", client))).body;
  const beforeA = await rowsOfA();
  // The same app gives back B's credential: only B's access ends.
  const ended = await revokeCredential({ client_id: client.client_id, token: tokenB.refresh_token }, A.sessionCookie);
  assert.deepEqual([ended.status, ended.text, ended.headers.get("cache-control")], [200, "", "no-store"]);
  assert.equal((await introspectToken(tokenB.access_token)).body.active, false);
  assert.deepEqual(changedTables(beforeA, await rowsOfA()), [], "none of A's rows changed");
  assert.equal((await introspectToken(tokenA.access_token)).body.active, true);

  // A token no one was issued is already gone. Another app, an app that does not say who it is, and a password are refused.
  const other = await registerClient();
  assert.equal((await revokeCredential({ client_id: client.client_id, token: "never-issued" })).status, 200);
  const refusals = [
    await revokeCredential({ client_id: other.client_id, token: tokenA.refresh_token }),
    await revokeCredential({ token: tokenA.refresh_token }),
    await revokeCredential({ client_id: client.client_id, client_secret: "x", token: tokenA.refresh_token }),
    await revokeCredential({ client_id: client.client_id }),
    await revokeCredential({ client_id: client.client_id, pdpp_disposition: "maybe", token: tokenA.refresh_token }),
    await revokeCredential({ client_id: client.client_id, pdpp_disposition: "keep", reported_at: new Date().toISOString(), token: tokenA.refresh_token }),
  ];
  assert.deepEqual(refusals.map((answer) => [answer.status, answer.body.error]), [
    [400, "invalid_grant"], [401, "invalid_client"], [401, "invalid_client"],
    [400, "invalid_request"], [400, "invalid_request"], [400, "invalid_request"],
  ]);
  assert.deepEqual(changedTables(beforeA, await rowsOfA()), [], "a refused request ends nothing");
  assert.ok(B.subject);
});

test("an app that disconnects ends its grant and passes on whether to delete the data", async () => {
  const client = await registerClient();
  const issue = async () => (await exchange(client, await approveFor("A", client))).body;
  const historyOf = async (grant: Body) =>
    (await send("/oauth/grant-lifecycle", { form: { client_id: client.client_id, grant_id: grant.grant_id, token: grant.access_token } })).body.grants[0];

  const metadata = await send("/.well-known/oauth-authorization-server", {});
  assert.equal(new URL(metadata.body.revocation_endpoint).pathname, "/oauth/revoke");
  assert.deepEqual(metadata.body.revocation_endpoint_auth_methods_supported, ["none", "private_key_jwt"]);

  // The access token alone ends only itself while the refresh token still covers the grant.
  const access = await issue();
  const lost = await revokeCredential({ client_id: client.client_id, pdpp_disposition: "delete", token: access.access_token });
  assert.deepEqual([lost.status, lost.body.error], [400, "invalid_request"], "a request to delete is never dropped silently");
  assert.equal((await introspectToken(access.access_token)).body.active, false, "the token the app gave back has ended");
  const again = await revokeCredential({ client_id: client.client_id, pdpp_disposition: "delete", token: access.access_token });
  assert.deepEqual([again.status, again.body], [lost.status, lost.body], "the same request gets the same answer");
  for (const choice of [{}, { pdpp_disposition: "keep" }]) {
    const { access_token } = await issue();
    assert.equal((await revokeCredential({ client_id: client.client_id, token: access_token, token_type_hint: "refresh_token", ...choice })).status, 200);
    assert.equal((await introspectToken(access_token)).body.active, false);
  }
  assert.equal((await refreshWith(client, access.refresh_token)).status, 200, "the grant goes on");

  // Once its refresh tokens have ended another way, here by the reuse of a replaced one, the dead access token is all the
  // app has left. The same request then ends the grant. It does not prove who asks, so no request to delete is recorded.
  const stranded = await issue();
  const giveBack = { client_id: client.client_id, pdpp_disposition: "delete", token: stranded.access_token };
  assert.equal((await revokeCredential(giveBack)).status, 400);
  const renewed = await refreshWith(client, stranded.refresh_token);
  assert.equal(renewed.status, 200);
  assert.equal((await refreshWith(client, stranded.refresh_token)).body.error, "invalid_grant");
  assert.equal((await refreshWith(client, renewed.body.refresh_token)).body.error, "invalid_grant", "no refresh token is left");
  assert.equal((await historyOf(stranded)).read_state, "active", "the grant itself has not ended");
  assert.equal((await revokeCredential(giveBack)).status, 200);
  const ended = await historyOf(stranded);
  assert.deepEqual([ended.read_state, ended.held_data], ["revoked", "permitted"]);

  // The current refresh token ends the grant and records the request to delete; repeating it changes nothing.
  const deleted = await issue();
  const reportedAt = new Date(Date.now() - 1000).toISOString();
  const disconnect = { client_id: client.client_id, pdpp_disposition: "delete", reported_at: reportedAt, token: deleted.refresh_token };
  assert.equal((await revokeCredential(disconnect)).status, 200);
  const told = await historyOf(deleted);
  assert.deepEqual([told.read_state, told.held_data], ["revoked", "erase"]);
  assert.equal((await refreshWith(client, deleted.refresh_token)).body.error, "invalid_grant");
  assert.equal((await revokeCredential({ ...disconnect, reported_at: new Date().toISOString() })).status, 200);
  const repeated = await historyOf(deleted);
  assert.deepEqual([repeated.ended_at, repeated.erasure], [told.ended_at, told.erasure]);

  // A replaced refresh token still ends the grant. It does not prove who asks now, so no request to delete is recorded.
  const replaced = await issue();
  assert.equal((await refreshWith(client, replaced.refresh_token)).status, 200);
  assert.equal((await revokeCredential({ client_id: client.client_id, pdpp_disposition: "delete", token: replaced.refresh_token })).status, 200);
  const unproven = await historyOf(replaced);
  assert.deepEqual([unproven.read_state, unproven.held_data], ["revoked", "permitted"]);
});

test("a token that could not be ended in the store is answered 503 and stays active", async () => {
  const client = await registerClient();
  const { access_token } = (await exchange(client, await approveFor("A", client))).body;
  const db = openPersonalDb(world.backend);
  const refuse = isPostgresStorageBackend()
    ? [
        "CREATE FUNCTION refuse_token_ending() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$",
        "CREATE TRIGGER refuse_token_ending BEFORE UPDATE OF revoked ON tokens FOR EACH ROW EXECUTE FUNCTION refuse_token_ending()",
      ]
    : ["CREATE TRIGGER refuse_token_ending BEFORE UPDATE OF revoked ON tokens BEGIN SELECT RAISE(ABORT, 'injected'); END"];
  const allow = isPostgresStorageBackend() ? "DROP FUNCTION refuse_token_ending() CASCADE" : "DROP TRIGGER refuse_token_ending";
  const request = { client_id: client.client_id, pdpp_disposition: "delete", token: access_token };
  for (const statement of refuse) await db.run(statement);
  try {
    const failed = await revokeCredential(request);
    assert.deepEqual([failed.status, failed.body.error], [503, "temporarily_unavailable"], failed.text);
    assert.ok(Number(failed.headers.get("retry-after")) > 0);
    assert.equal((await introspectToken(access_token)).body.active, true);
  } finally {
    await db.run(allow);
  }
  assert.equal((await revokeCredential(request)).status, 400);
  assert.equal((await introspectToken(access_token)).body.active, false);
});

/** The app asks for its lost lifecycle access back, in the browser of the signed-in person. */
async function askRecovery(who: Who, client: { client_id: string }, details: unknown) {
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL("/oauth/authorize", world.asUrl);
  url.searchParams.set("client_id", client.client_id);
  url.searchParams.set("redirect_uri", REDIRECT);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", "recovery-state");
  url.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("authorization_details", JSON.stringify(details));
  const cookie = world.people[who].sessionCookie;
  const authorize = await send(url.pathname + url.search, { cookie });
  const requestUri = new URL(authorize.headers.get("location") ?? "https://none.example").searchParams.get("request_uri");
  return { authorize, requestUri: requestUri as string, verifier };
}

const recoveryOf = (...grantIds: string[]) => [{ grant_ids: grantIds, type: "https://pdpp.dev/grant-lifecycle" }];

test("a lost app recovers grant history, and nothing else, for its own grants of the person who approves", async () => {
  const { A, B } = world.people;
  const client = await registerClient();
  const lost = (await exchange(client, await approveFor("A", client))).body;
  const reviewOf = (requestUri: string, cookie: string) =>
    send(`/consent?request_uri=${encodeURIComponent(requestUri)}`, { cookie });
  const decide = (decision: string, requestUri: string, cookie: string) =>
    send(`/consent/${decision}`, { body: { confirm_reviewed_decision: "true", request_uri: requestUri }, cookie });

  const asked = await askRecovery("A", client, recoveryOf(lost.grant_id));
  const review = await reviewOf(asked.requestUri, A.sessionCookie);
  assert.equal(review.status, 200, review.text);
  assert.deepEqual(
    review.body.recovery.grants.map((grant: Body) => [grant.grant_id, grant.client_id, grant.source_id, grant.purpose_description]),
    [[lost.grant_id, client.client_id, gmailManifest().source.id, "Use PDPP data through hosted MCP."]],
  );
  assert.ok(Number.isFinite(Date.parse(review.body.recovery.grants[0].issued_at)));
  assert.match(review.body.recovery.statement, /no read or processing authority/u);

  const approved = await decide("approve", asked.requestUri, A.sessionCookie);
  assert.equal(approved.status, 200, approved.text);
  const returned = new URL(approved.body.redirect_uri);
  assert.equal(returned.searchParams.get("state"), "recovery-state");
  const code = returned.searchParams.get("code") as string;
  assert.notEqual((await decide("approve", asked.requestUri, A.sessionCookie)).status, 200, "one request is approved once");

  const token = await exchange(client, { code, verifier: asked.verifier });
  assert.equal(token.status, 200, token.text);
  assert.equal(token.body.refresh_token, undefined);
  assert.deepEqual(token.body.authorization_details, recoveryOf(lost.grant_id));
  assert.equal((await exchange(client, { code, verifier: asked.verifier })).body.error, "invalid_grant", "a code redeems once");
  assert.equal((await introspectToken(token.body.access_token)).body.active, false, "it is no read token");
  const read = await fetch(new URL("/v1/streams", world.rsUrl), { headers: { Authorization: `Bearer ${token.body.access_token}` } });
  assert.equal(read.status, 401);
  const history = await send("/oauth/grant-lifecycle", {
    form: { client_id: client.client_id, grant_id: lost.grant_id, token: token.body.access_token },
  });
  assert.equal(history.status, 200, history.text);
  assert.equal(history.body.grants[0].read_state, "active");

  // A grant of another person, an unknown grant and a mix with an own grant get one answer, which names no grant.
  const refusals: Body[] = [];
  for (const [who, details] of [
    ["B", recoveryOf(lost.grant_id)],
    ["A", recoveryOf("grant_unknown")],
    ["A", recoveryOf(lost.grant_id, "grant_unknown")],
  ] as const) {
    const { requestUri } = await askRecovery(who, client, details);
    const cookie = world.people[who].sessionCookie;
    const refused = await reviewOf(requestUri, cookie);
    assert.equal(refused.status, 400, refused.text);
    assert.equal(refused.body.error, "invalid_authorization_details");
    assert.ok(!refused.text.includes("grant_unknown") && !refused.text.includes(lost.grant_id));
    assert.equal((await decide("approve", requestUri, cookie)).status, 400);
    refusals.push(refused.body);
    const denied = await decide("deny", requestUri, cookie);
    const location = denied.headers.get("location") ?? denied.body?.redirect_uri;
    if (location) {
      assert.equal(new URL(location).searchParams.get("error"), "invalid_authorization_details");
    }
  }
  assert.deepEqual(refusals[1], refusals[0]);
  assert.deepEqual(refusals[2], refusals[0]);
  assert.ok(B.subject);
});

test("a recovery request that is malformed or mixed with a data request is refused before anyone is asked", async () => {
  const client = await registerClient();
  for (const details of [
    [{ type: "https://pdpp.dev/grant-lifecycle" }],
    recoveryOf(),
    [...recoveryOf("grant_a"), ...recoveryOf("grant_b")],
    [...recoveryOf("grant_a"), { type: "https://pdpp.dev/data-access" }],
  ]) {
    const pushed = await send("/oauth/par", {
      body: {
        authorization_details: details,
        client_id: client.client_id,
        code_challenge: createHash("sha256").update("verifier").digest("base64url"),
        code_challenge_method: "S256",
        redirect_uri: REDIRECT,
        response_type: "code",
      },
    });
    assert.equal(pushed.status, 400, pushed.text);
    assert.match(pushed.text, /invalid_authorization_details/u);
  }
});

test("AS POST /_ref/grants/lifecycle-token/disable", async () => {
  const { A, B } = world.people;
  const db = openPersonalDb(world.backend);
  const rowsOfA = async () => await hashPersonRows(db, await readSchema(db), A.subject);
  const client = await registerClient();
  const first = (await exchange(client, await approveFor("A", client))).body;
  const second = (await exchange(client, await approveFor("A", client))).body;
  const disable = (body: unknown, cookie: string) => send("/_ref/grants/lifecycle-token/disable", { body, cookie });
  const ask = (token: string, grantId: string) =>
    send("/oauth/grant-lifecycle", { form: { client_id: client.client_id, grant_id: grantId, token } });

  // B, holding A's own token and grant, changes nothing of A's and is told what an unknown token gets.
  const beforeB = await rowsOfA();
  const byGrant = { client_id: client.client_id, grant_id: first.grant_id };
  for (const body of [{ token: first.access_token }, byGrant, { token: "never-issued" }]) {
    const answer = await disable(body, B.sessionCookie);
    assert.deepEqual([answer.status, answer.text], [204, ""]);
  }
  assert.deepEqual(changedTables(beforeB, await rowsOfA()), [], "none of A's rows changed");
  assert.equal((await ask(first.access_token, first.grant_id)).status, 200);

  // A disables one token: only that token loses grant history; the grant and reading go on.
  assert.equal((await disable({ token: first.access_token }, A.sessionCookie)).status, 204);
  const refused = await ask(first.access_token, first.grant_id);
  assert.deepEqual([refused.status, refused.body.error], [401, "invalid_token"]);
  assert.equal((await ask(first.refresh_token, first.grant_id)).status, 200);
  assert.equal((await introspectToken(first.access_token)).body.active, true);

  // A disables everything the app holds for one grant; its other grant is untouched.
  assert.equal((await disable(byGrant, A.sessionCookie)).status, 204);
  assert.equal((await ask(first.refresh_token, first.grant_id)).status, 401);
  assert.equal((await ask(second.access_token, second.grant_id)).status, 200);

  for (const body of [{}, { grant_id: first.grant_id }, { ...byGrant, token: first.access_token }]) {
    assert.equal((await disable(body, A.sessionCookie)).status, 400);
  }
});

test(AUTHORIZATION_CODE_PROOF, async () => {
  const { A, B } = world.people;
  const client = await registerClient();
  const codeA = await approveFor("A", client);
  const codeB = await approveFor("B", client);
  const tokenA = await exchange(client, codeA);
  const tokenB = await exchange(client, codeB);
  assert.equal(tokenA.status, 200, tokenA.text);
  assert.equal(tokenB.status, 200, tokenB.text);
  const seenA = await introspectToken(tokenA.body.access_token);
  const seenB = await introspectToken(tokenB.body.access_token);
  assert.equal(seenA.body.subject_id, A.subject);
  assert.equal(seenB.body.subject_id, B.subject);
  assert.notEqual(tokenA.body.grant_id, tokenB.body.grant_id);
  // The grant shows the app's own handles; the bindings beside it say which connections of the server they stand for.
  const instances = (body: Body) =>
    (body.pdpp_instance_bindings as { rs_instance: string }[]).map((binding) => binding.rs_instance);
  assert.deepEqual([...new Set(instances(seenA.body))], [A.connectionId], "A's token names only A's connection");
  assert.deepEqual([...new Set(instances(seenB.body))], [B.connectionId], "B's token names only B's connection");

  // B acts against A's code: B's sign-in on the exchange does not move it. A code approved for A gives A's token.
  const codeAForB = await approveFor("A", client);
  const viaB = await send("/oauth/token", {
    cookie: B.sessionCookie,
    form: {
      client_id: client.client_id,
      code: codeAForB.code,
      code_verifier: codeAForB.verifier,
      grant_type: "authorization_code",
      redirect_uri: REDIRECT,
    },
  });
  assert.equal(viaB.status, 200, viaB.text);
  const seenViaB = await introspectToken(viaB.body.access_token);
  assert.equal(seenViaB.body.subject_id, A.subject, "a code approved for A is A's even when B's session is on the request");
  assert.notEqual(seenViaB.body.subject_id, B.subject);

  // A code redeems once; the replay is refused and touches nobody's token.
  const replay = await exchange(client, codeA);
  assert.equal(replay.body.error, "invalid_grant");
  assert.equal((await introspectToken(tokenA.body.access_token)).body.active, true);
  assert.equal((await introspectToken(tokenB.body.access_token)).body.active, true);

  // A's refresh token rotates A's family only; B's refresh token is untouched and still B's.
  const refreshA = await send("/oauth/token", {
    form: { client_id: client.client_id, grant_type: "refresh_token", refresh_token: tokenA.body.refresh_token },
  });
  assert.equal(refreshA.status, 200, refreshA.text);
  assert.equal(refreshA.body.grant_id, tokenA.body.grant_id);
  assert.equal((await introspectToken(refreshA.body.access_token)).body.subject_id, A.subject);
  const refreshB = await send("/oauth/token", {
    form: { client_id: client.client_id, grant_type: "refresh_token", refresh_token: tokenB.body.refresh_token },
  });
  assert.equal(refreshB.status, 200, refreshB.text);
  assert.equal(refreshB.body.grant_id, tokenB.body.grant_id);
  assert.equal((await introspectToken(refreshB.body.access_token)).body.subject_id, B.subject);
  // The refresh endpoint holds no way to name a person: A's refresh token cannot be spent for B's grant.
  assert.notEqual(refreshA.body.grant_id, tokenB.body.grant_id);
});

test(DEVICE_CODE_PROOF, async () => {
  const { A, B } = world.people;
  const started = {
    A: await initiateOwnerDeviceAuthorization("pdpp_cli", { subjectId: A.subject }),
    B: await initiateOwnerDeviceAuthorization("pdpp_cli", { subjectId: B.subject }),
  };
  const poll = (who: Who) =>
    send("/oauth/token", {
      form: {
        client_id: "pdpp_cli",
        device_code: String(started[who].device_code),
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      },
    });
  // B alone decides B's request. A's code, polled while only B has approved, is still pending.
  await approveOwnerDeviceAuthorization(String(started.B.user_code), scopeFor(B.subject));
  const pendingForA = await poll("A");
  assert.equal(pendingForA.body.error, "authorization_pending");
  const forB = await poll("B");
  assert.equal(forB.status, 200, forB.text);
  assert.equal((await introspectToken(forB.body.access_token)).body.subject_id, B.subject);
  // Poll pacing applies only while pending; once approved A can redeem immediately.
  await approveOwnerDeviceAuthorization(String(started.A.user_code), scopeFor(A.subject));
  const forA = await poll("A");
  assert.equal(forA.status, 200, forA.text);
  assert.equal((await introspectToken(forA.body.access_token)).body.subject_id, A.subject);
  assert.notEqual(forA.body.access_token, forB.body.access_token);
});

test(INTROSPECT_PROOF, async () => {
  const { A, B } = world.people;
  const seenB = await introspectToken(B.app.accessToken);
  assert.equal(seenB.body.active, true);
  assert.equal(seenB.body.subject_id, B.subject);
  assert.equal(seenB.body.grant_id, B.app.grantId);
  const text = JSON.stringify(seenB.body);
  for (const marker of [A.subject, A.app.grantId, A.connectionId, A.app.accessToken]) {
    assert.ok(!text.includes(marker), `B's token answer names ${marker}`);
  }
  const unknown = await introspectToken("not-a-token");
  assert.equal(unknown.body.active, false);
  assert.deepEqual(Object.keys(unknown.body).filter((key) => !["active", "aud", "iss"].includes(key)), []);
  const bare = await send("/introspect", { body: { token: B.app.accessToken } });
  assert.equal(bare.status, 401, "the route answers only the resource server's own credentials");
});

test(AUTHORIZE_PROOF, async () => {
  const { A, B } = world.people;
  const client = await registerClient();
  const base = new URL("/oauth/authorize", world.asUrl);
  base.searchParams.set("client_id", client.client_id);
  base.searchParams.set("redirect_uri", REDIRECT);
  base.searchParams.set("response_type", "code");
  base.searchParams.set("code_challenge", createHash("sha256").update("verifier").digest("base64url"));
  base.searchParams.set("code_challenge_method", "S256");
  // A's authorization with no sources named: the picker challenge is parked for A.
  const started = await send(base.pathname + base.search, { cookie: A.sessionCookie });
  assert.equal(started.status, 302, started.text);
  const challenge = new URL(started.headers.get("location") as string).searchParams.get("challenge") as string;
  assert.match(challenge, /^cc_/u);
  const read = (cookie: string) =>
    send(`/oauth/authorize/mcp-package?consent_challenge=${encodeURIComponent(challenge)}`, { cookie });
  assert.equal((await read(A.sessionCookie)).status, 200, "control: A reads their own challenge");
  const unknownChallenge = await send("/oauth/authorize/mcp-package?consent_challenge=cc_nothing", { cookie: B.sessionCookie });
  const readByB = await read(B.sessionCookie);
  assert.equal(readByB.status, 404);
  assert.equal(readByB.body.error_description, unknownChallenge.body.error_description, "B's answer for A's challenge is the answer for one that names nothing");
  for (const path of ["/oauth/authorize/mcp-package/cancel", "/oauth/authorize/mcp-package", "/oauth/authorize/mcp-package/confirm"]) {
    const decided = await send(path, { body: { consent_challenge: challenge }, cookie: B.sessionCookie });
    assert.equal(decided.status, 404, `${path}: ${decided.text}`);
  }
  assert.equal((await read(A.sessionCookie)).status, 200, "B's refused decisions left A's challenge pending");

  // A request that names its sources is parked unbound. The first person to review it claims it and sees it
  // resolved against their own connections only; for anyone else it is a request that no longer exists.
  const parked = await send(
    `${base.pathname}${base.search}&authorization_details=${encodeURIComponent(
      JSON.stringify([
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/personal_ai_assistant",
          purpose_description: "Use this data for personal ai assistant.",
          source: { id: gmailManifest().source.id, kind: "connector" },
          streams: [{ fields: ["*"], name: "*" }],
          type: "https://pdpp.dev/data-access",
        },
      ]),
    )}`,
    { cookie: A.sessionCookie },
  );
  const requestUri = new URL(parked.headers.get("location") as string).searchParams.get("request_uri") as string;
  const review = (uri: string, who: Who) =>
    send("/consent/review", { body: { request_uri: uri }, cookie: world.people[who].sessionCookie });
  const reviewA = await review(requestUri, "A");
  assert.equal(reviewA.status, 200, reviewA.text);
  assert.ok(reviewA.text.includes(A.connectionId) && !reviewA.text.includes(B.connectionId), "A's review names only A's connection");
  const reviewB = await review(requestUri, "B");
  const reviewNothing = await review("urn:pdpp:pending-consent:dc_0000000000000000", "B");
  assert.equal(reviewB.status, reviewNothing.status, "B is told what anyone is told about a request that does not exist");
  assert.notEqual(reviewB.status, 200);
  assert.ok(!reviewB.text.includes(A.connectionId), "nothing of A's is in B's answer");
  const approveB = await send("/consent/approve", {
    body: { approval_review_revision: reviewA.body.approval_review_revision, confirm_reviewed_decision: "1", request_uri: requestUri },
    cookie: B.sessionCookie,
  });
  assert.notEqual(approveB.status, 302, "B cannot approve the request A claimed");
  assert.equal((await review(requestUri, "A")).status, 200, "A's claim survives B's attempts");
});
