// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test, { after, before } from "node:test";

import { approveOwnerDeviceAuthorization, initiateOwnerDeviceAuthorization } from "../server/auth.ts";
import { basicIntrospectionAuthorization } from "../server/introspection-http.ts";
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
  const instances = (body: Body) =>
    (body.authorization_details as { streams: { instance_ids: string[] }[] }[]).flatMap((entry) =>
      entry.streams.flatMap((stream) => stream.instance_ids),
    );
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
