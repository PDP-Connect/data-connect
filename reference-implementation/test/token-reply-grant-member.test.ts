// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Core, "Client-visible authorization result": every successful token reply that
 * issues a client access token carries one `authorization_details` element per
 * covered grant, each `{ type, grant }`. The members existing clients read from
 * the element stay where they are; `grant` is added beside them and holds the
 * client's own pairwise identifiers, never a stored id.
 */

import assert from "node:assert/strict";
import "./helpers/configured-console-origin.ts";
import test from "node:test";
import { exchangeOAuthRefreshToken, getGrantPackageAccess, introspect, revokeGrant } from "../server/auth.ts";
import { __setCrashPointHookForTest } from "../server/crash-point.ts";
import { fillSqliteGrantDigests, getDb } from "../server/db.ts";
import {
  closeServer,
  completeMultiSourcePackageFlow,
  fetchJson,
  introspectAccessToken,
  mustExist,
  prepareOauthCodeFlow,
  registerAuthCodeClient,
  registerAuthorizedGithub,
  registerAuthorizedSpotify,
  startOpenTestServer,
  type GrantPackageAccess,
} from "./hosted-mcp-oauth.fixture.ts";

/**
 * Every stored id the server holds for this token (the subject and each connection's instance id), read from the
 * server's own introspection of the token, plus the `cin_` prefix stored instance ids carry.
 */
async function storedIdsFor(accessToken: string): Promise<string[]> {
  const info = await introspect(accessToken);
  const grant = info.grant as { streams?: { instance_ids?: string[] }[] } | undefined;
  return [
    mustExist(info.subject_id as string | undefined, "the stored subject id"),
    ...(grant?.streams ?? []).flatMap((stream) => stream.instance_ids ?? []),
  ];
}

interface PackageGrant {
  grant_id: string;
  source: { id: string };
  streams: { instance_ids: string[]; name: string }[];
}

/** Scan the WHOLE reply, not only `grant`, for a stored id. Returns the leaks as `path: value`. */
function findStoredIdLeaks(reply: unknown, stored: readonly string[]): string[] {
  const leaks: string[] = [];
  const walk = (value: unknown, path: string): void => {
    if (typeof value === "string") {
      if (stored.some((id) => value.includes(id)) || /\bcin_/.test(value)) {
        leaks.push(`${path}: ${value}`);
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}[${index}]`));
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        walk(item, `${path}.${key}`);
      }
    }
  };
  walk(reply, "reply");
  return leaks;
}

type ReplyStream = { instance_ids?: string[] };
type ReplyGrant = { grant_id: string; streams: ReplyStream[]; subject: { id: string } };

async function assertNoStoredIdAnywhere(body: Record<string, unknown>): Promise<void> {
  const stored = await storedIdsFor(body.access_token as string);
  const grant = (body.authorization_details as { grant: ReplyGrant; streams: ReplyStream[] }[])[0];
  const element = mustExist(grant, "one element per covered grant");
  const handles = element.grant.streams.flatMap((stream) => stream.instance_ids ?? []);
  assert.ok(handles.length > 0, "the grant names at least one instance handle");
  assert.notEqual(element.grant.subject.id, stored[0], "subject.id is a handle, not the stored subject");
  // The flat members name the same handles as `grant`, in the same order.
  assert.deepEqual(
    element.streams.map((stream) => stream.instance_ids),
    element.grant.streams.map((stream) => stream.instance_ids)
  );
  assert.deepEqual(findStoredIdLeaks(body, stored), []);
}

test("the token reply carries the grant beside the flat members, with the app's own handles", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const { code, verifier } = await prepareOauthCodeFlow({ asUrl, client, manifest });
    const reply = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: "https://client.example/callback",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    type Element = {
      access_mode: string;
      grant?: {
        client: { client_id: string };
        grant_id: string;
        issued_at: string;
        source: { id: string };
        streams: { instance_ids?: string[] }[];
        subject: { id: string };
        access_mode: string;
      };
      source: { id: string };
      streams: unknown[];
      type: string;
    };
    const details = reply.body.authorization_details as Element[];
    assert.equal(details.length, 1);
    const element = mustExist(details[0], "one element per covered grant");

    // Nothing an existing client reads moved.
    assert.equal(element.type, "https://pdpp.dev/data-access");
    assert.equal(element.access_mode, "continuous");
    assert.ok(Array.isArray(element.streams) && element.streams.length > 0);
    assert.ok(element.source?.id);

    // The new member is the whole grant.
    const grant = mustExist(element.grant, "authorization_details[0].grant");
    assert.equal(grant.grant_id, reply.body.grant_id);
    assert.equal(grant.client.client_id, client.client_id);
    assert.equal(grant.source.id, element.source.id);
    assert.equal(grant.access_mode, "continuous");
    assert.ok(grant.issued_at);
    assert.ok(grant.subject.id);

    // It names the app's own handles, not the stored ids.
    for (const stream of grant.streams) {
      for (const id of stream.instance_ids ?? []) {
        assert.match(id, /^inst_v1_/);
      }
    }
    assert.match(grant.subject.id, /^[A-Za-z0-9_-]+$/);
    assert.doesNotMatch(JSON.stringify(grant), /"cin_/);
    await assertNoStoredIdAnywhere(reply.body);
  } finally {
    await closeServer(server);
  }
});

test("a refresh reply carries the same grant element, with the app's own handles", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const { code, verifier } = await prepareOauthCodeFlow({ asUrl, client, manifest });
    const post = (params: Record<string, string>) =>
      fetchJson(`${asUrl}/oauth/token`, {
        body: new URLSearchParams(params).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
    const first = await post({
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: "https://client.example/callback",
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const refreshed = await post({
      client_id: client.client_id,
      grant_type: "refresh_token",
      refresh_token: mustExist(first.body.refresh_token as string | undefined, "a refresh token"),
    });
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    type ReplyElement = {
      grant?: { grant_id: string; streams: { instance_ids?: string[] }[]; subject: { id: string } };
      type: string;
    };
    const details = mustExist(
      refreshed.body.authorization_details as ReplyElement[] | undefined,
      "authorization_details on the refresh reply"
    );
    assert.equal(details.length, 1);
    const element = mustExist(details[0], "one element per covered grant");
    assert.equal(element.type, "https://pdpp.dev/data-access");
    const grant = mustExist(element.grant, "authorization_details[0].grant");
    const firstGrant = mustExist(
      (first.body.authorization_details as ReplyElement[])[0]?.grant,
      "the first reply's grant"
    );
    assert.equal(grant.grant_id, refreshed.body.grant_id);
    // Same pairwise names as the first reply.
    assert.equal(grant.subject.id, firstGrant.subject.id);
    assert.deepEqual(
      (grant.streams as { instance_ids?: string[] }[]).map((s) => s.instance_ids),
      (firstGrant.streams as { instance_ids?: string[] }[]).map((s) => s.instance_ids)
    );
    assert.doesNotMatch(JSON.stringify(grant), /"cin_/);
    await assertNoStoredIdAnywhere(refreshed.body);
  } finally {
    await closeServer(server);
  }
});

test("a refresh whose grant ends after the tokens rotate is refused, not answered with tokens", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const { code, verifier } = await prepareOauthCodeFlow({ asUrl, client, manifest });
    const post = (params: Record<string, string>) =>
      fetchJson(`${asUrl}/oauth/token`, {
        body: new URLSearchParams(params).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
    const first = await post({
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: "https://client.example/callback",
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    // The owner ends the grant after the new tokens are committed and before the reply is built.
    __setCrashPointHookForTest((name) => {
      if (name === "oauth-refresh:after-rotation") {
        getDb().prepare("UPDATE grants SET status = 'revoked' WHERE grant_id = ?").run(first.body.grant_id as string);
      }
    });
    const refreshed = await post({
      client_id: client.client_id,
      grant_type: "refresh_token",
      refresh_token: mustExist(first.body.refresh_token as string | undefined, "a refresh token"),
    });
    assert.equal(refreshed.status, 400, JSON.stringify(refreshed.body));
    assert.equal(refreshed.body.error, "invalid_grant");
    assert.equal(refreshed.body.access_token, undefined);
    assert.equal(refreshed.body.refresh_token, undefined);
  } finally {
    __setCrashPointHookForTest(null);
    await closeServer(server);
  }
});

test("a refresh whose projection fails leaves the refresh token usable for a retry", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const { code, verifier } = await prepareOauthCodeFlow({ asUrl, client, manifest });
    const post = (params: Record<string, string>) =>
      fetchJson(`${asUrl}/oauth/token`, {
        body: new URLSearchParams(params).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
    const first = await post({
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: "https://client.example/callback",
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const refreshToken = mustExist(first.body.refresh_token as string | undefined, "a refresh token");
    // The projection fails once (a lock timeout, say): the refresh fails, and nothing was rotated.
    await assert.rejects(
      exchangeOAuthRefreshToken({
        clientId: client.client_id,
        projectClientGrant: () => Promise.resolve(null),
        refreshToken,
      }),
      { code: "server_error" }
    );
    // The same refresh token still works, and does not count as reused.
    const retried = await post({ client_id: client.client_id, grant_type: "refresh_token", refresh_token: refreshToken });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    await assertNoStoredIdAnywhere(retried.body);
  } finally {
    await closeServer(server);
  }
});

async function signedInWithRefreshToken() {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const manifest = await registerAuthorizedSpotify(asUrl);
  const client = await registerAuthCodeClient(asUrl);
  const { code, verifier } = await prepareOauthCodeFlow({ asUrl, client, manifest });
  const post = (params: Record<string, string>) =>
    fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams(params).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
  const first = await post({
    client_id: client.client_id,
    code,
    code_verifier: verifier,
    grant_type: "authorization_code",
    redirect_uri: "https://client.example/callback",
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  return {
    accessToken: first.body.access_token as string,
    clientId: client.client_id,
    close: () => closeServer(server),
    grantId: first.body.grant_id as string,
    post,
    refreshToken: mustExist(first.body.refresh_token as string | undefined, "a refresh token"),
  };
}

test("a replayed refresh token is answered by reuse detection even when the projection would fail", async () => {
  const app = await signedInWithRefreshToken();
  try {
    const rotated = await app.post({
      client_id: app.clientId,
      grant_type: "refresh_token",
      refresh_token: app.refreshToken,
    });
    assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
    let projected = 0;
    await assert.rejects(
      exchangeOAuthRefreshToken({
        clientId: app.clientId,
        projectClientGrant: () => {
          projected += 1;
          return Promise.resolve(null);
        },
        refreshToken: app.refreshToken,
      }),
      { code: "invalid_grant", fresh_authorization_required: true }
    );
    assert.equal(projected, 0, "the projection did not run for a replayed token");
    // The replay revoked the family: the successor no longer works.
    const successor = await app.post({
      client_id: app.clientId,
      grant_type: "refresh_token",
      refresh_token: rotated.body.refresh_token as string,
    });
    assert.equal(successor.status, 400, JSON.stringify(successor.body));
  } finally {
    await app.close();
  }
});

test("an expired or a revoked refresh token never runs the projection", async () => {
  for (const how of ["expired", "revoked"] as const) {
    const app = await signedInWithRefreshToken();
    try {
      if (how === "expired") {
        getDb()
          .prepare("UPDATE oauth_refresh_tokens SET expires_at = ? WHERE grant_id = ?")
          .run(new Date(Date.now() - 60_000).toISOString(), app.grantId);
      } else {
        await revokeGrant(app.grantId);
      }
      let projected = 0;
      await assert.rejects(
        exchangeOAuthRefreshToken({
          clientId: app.clientId,
          projectClientGrant: () => {
            projected += 1;
            return Promise.resolve(null);
          },
          refreshToken: app.refreshToken,
        }),
        { code: "invalid_grant" },
        how
      );
      assert.equal(projected, 0, `the projection did not run for an ${how} token`);
    } finally {
      await app.close();
    }
  }
});

test("a concurrent replay revoking the family after rotation does not refuse the winning refresh", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const { code, verifier } = await prepareOauthCodeFlow({ asUrl, client, manifest });
    const post = (params: Record<string, string>) =>
      fetchJson(`${asUrl}/oauth/token`, {
        body: new URLSearchParams(params).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
    const first = await post({
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: "https://client.example/callback",
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    // Deterministic form of the concurrent race: the loser presents the same refresh token, is refused as reuse,
    // and its family revocation (the exact writes reuse detection makes) commits after the winner's rotation and
    // before the winner's reply is built. The grant itself stays live.
    __setCrashPointHookForTest((name) => {
      if (name === "oauth-refresh:after-rotation") {
        const db = getDb();
        const family = db
          .prepare("SELECT family_id FROM oauth_refresh_tokens WHERE grant_id = ? ORDER BY generation DESC LIMIT 1")
          .get(first.body.grant_id as string) as { family_id: string };
        db.prepare("UPDATE oauth_refresh_tokens SET status = 'revoked', revoked_at = ? WHERE family_id = ? AND status <> 'revoked'").run(
          new Date().toISOString(),
          family.family_id
        );
        db.prepare("UPDATE tokens SET revoked = 1 WHERE refresh_family_id = ? AND revoked = 0").run(family.family_id);
      }
    });
    const refreshed = await post({
      client_id: client.client_id,
      grant_type: "refresh_token",
      refresh_token: first.body.refresh_token as string,
    });
    // Exactly one of the pair succeeds: this winner answers 200 with its element, as before the post-rotation
    // introspection made the outcome depend on which commit landed first.
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    assert.ok(refreshed.body.access_token);
    assert.ok(refreshed.body.refresh_token);
    const details = mustExist(
      refreshed.body.authorization_details as { grant?: { grant_id: string }; type: string }[] | undefined,
      "authorization_details on the winning refresh reply"
    );
    assert.equal(details.length, 1);
    assert.equal(mustExist(details[0], "one element per covered grant").grant?.grant_id, refreshed.body.grant_id);
    // The family revocation is not undone: the winner's tokens are inactive for every later use.
    assert.equal((await introspect(refreshed.body.access_token as string)).active, false);
  } finally {
    __setCrashPointHookForTest(null);
    await closeServer(server);
  }
});

test("a renewal the rotation would refuse never runs the projection", async () => {
  const cases = ["consumed one-time grant", "ended grant, refresh row still active", "wrong client"] as const;
  for (const how of cases) {
    const app = await signedInWithRefreshToken();
    try {
      if (how === "consumed one-time grant") {
        // The stored grant document must agree with the row, or the row is refused as malformed for another reason.
        const stored = getDb().prepare("SELECT grant_json FROM grants WHERE grant_id = ?").get(app.grantId) as { grant_json: string };
        const document = JSON.parse(stored.grant_json) as Record<string, unknown>;
        document.access_mode = "single_use";
        getDb()
          .prepare("UPDATE grants SET grant_digest = NULL, access_mode = 'single_use', consumed = 1, grant_json = ? WHERE grant_id = ?")
          .run(JSON.stringify(document), app.grantId);
      } else if (how === "ended grant, refresh row still active") {
        getDb().prepare("UPDATE grants SET status = 'revoked' WHERE grant_id = ?").run(app.grantId);
      }
      let projected = 0;
      await assert.rejects(
        exchangeOAuthRefreshToken({
          clientId: how === "wrong client" ? "someone-else" : app.clientId,
          projectClientGrant: () => {
            projected += 1;
            return Promise.resolve(null);
          },
          refreshToken: app.refreshToken,
        }),
        { code: "invalid_grant" },
        how
      );
      assert.equal(projected, 0, `the projection did not run: ${how}`);
    } finally {
      await app.close();
    }
  }
});

test("a token that covers several grants lists each one as its own element, at sign-in and at renewal", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const renew = (clientId: string, refreshToken: string) =>
    fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({ client_id: clientId, grant_type: "refresh_token", refresh_token: refreshToken }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const { packageId, refreshToken, reply } = await completeMultiSourcePackageFlow({
      asUrl,
      client,
      connectorIds: [spotify.connector_id, github.connector_id],
    });
    const access = mustExist((await getGrantPackageAccess(packageId)) as GrantPackageAccess | null, "the live package");
    const covered = access.members.map(({ grant_id }) => grant_id).sort();
    assert.equal(covered.length, 2);
    const stored = access.members.flatMap(({ grant }) => {
      const { subject, streams } = grant as unknown as { subject: { id: string }; streams: { instance_ids?: string[] }[] };
      return [subject.id, ...streams.flatMap((stream) => stream.instance_ids ?? [])];
    });
    const listed = (body: Record<string, unknown>) =>
      (body.authorization_details as { grant: { grant_id: string }; type: string }[]).map(({ grant, type }) => {
        assert.equal(type, "https://pdpp.dev/data-access");
        return grant.grant_id;
      });

    // What the server tells its own data side about the token: the same grants in full, and for each of them the stored
    // connection behind every handle, so the data side needs no second question.
    const assertResolved = async (body: Record<string, unknown>, grantIds: readonly string[]) => {
      const answer = await introspectAccessToken(asUrl, body.access_token as string);
      assert.equal(answer.active, true);
      assert.deepEqual(answer.authorization_details, body.authorization_details);
      const handles = (body.authorization_details as { grant: PackageGrant }[]).flatMap(({ grant }) =>
        grant.streams.flatMap(({ instance_ids, name }) => instance_ids.map((id) => [grant.grant_id, grant.source.id, name, id]))
      );
      const bindings = answer.pdpp_instance_bindings as Record<string, string>[];
      assert.deepEqual(bindings.map((b) => [b.grant_id, b.source_id, b.stream, b.instance_id]), handles);
      for (const { grant, grant_id: id } of access.members.filter((member) => grantIds.includes(member.grant_id))) {
        const { streams } = grant as unknown as PackageGrant;
        assert.deepEqual(
          bindings.filter((b) => b.grant_id === id).map((b) => [b.stream, b.rs_instance]),
          streams.flatMap(({ instance_ids, name }) => instance_ids.map((stored) => [name, stored]))
        );
      }
    };

    assert.deepEqual(listed(reply).sort(), covered);
    await assertResolved(reply, covered);
    assert.deepEqual(findStoredIdLeaks(reply.authorization_details, stored), []);

    const renewed = await renew(client.client_id, mustExist(refreshToken, "a refresh token"));
    assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
    assert.deepEqual(listed(renewed.body).sort(), covered);
    await assertResolved(renewed.body, covered);
    assert.deepEqual(findStoredIdLeaks(renewed.body.authorization_details, stored), []);

    // One grant ends: the token still covers the other, and the reply says so.
    const [ended, kept] = covered as [string, string];
    await revokeGrant(ended);
    const after = await renew(client.client_id, renewed.body.refresh_token as string);
    assert.equal(after.status, 200, JSON.stringify(after.body));
    assert.deepEqual(listed(after.body), [kept]);
    await assertResolved(after.body, [kept]);
  } finally {
    await closeServer(server);
  }
});

test("a stored grant that was widened on its own is not active, not renewed, and not repaired at the next start", async () => {
  const app = await signedInWithRefreshToken();
  try {
    const db = getDb();
    const { grant_digest: issued } = db.prepare("SELECT grant_digest FROM grants WHERE grant_id = ?").get(app.grantId) as { grant_digest: string };
    assert.match(issued, /^[0-9a-f]{64}$/, "a grant is issued with its check value");
    assert.equal((await introspect(app.accessToken)).active, true, "the grant as issued");
    db.prepare("UPDATE grants SET grant_json = json_insert(grant_json, '$.streams[0].fields[#]', 'a_field_nobody_approved') WHERE grant_id = ?").run(app.grantId);
    fillSqliteGrantDigests(db);
    assert.notEqual((await introspect(app.accessToken)).active, true);
    const renewed = await app.post({ client_id: app.clientId, grant_type: "refresh_token", refresh_token: app.refreshToken });
    assert.ok(renewed.status >= 400 && renewed.status < 500, JSON.stringify(renewed.body));
    assert.equal(renewed.body.access_token, undefined);

    // A grant stored before the column existed gets its value once.
    db.prepare("UPDATE grants SET grant_json = json_remove(grant_json, '$.streams[0].fields[#-1]'), grant_digest = NULL WHERE grant_id = ?").run(app.grantId);
    fillSqliteGrantDigests(db);
    assert.equal((db.prepare("SELECT grant_digest FROM grants WHERE grant_id = ?").get(app.grantId) as { grant_digest: string }).grant_digest, issued);
    assert.equal((await introspect(app.accessToken)).active, true);
  } finally {
    await app.close();
  }
});
