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
import {
  closeServer,
  fetchJson,
  mustExist,
  prepareOauthCodeFlow,
  registerAuthCodeClient,
  registerAuthorizedSpotify,
  startOpenTestServer,
} from "./hosted-mcp-oauth.fixture.ts";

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
  } finally {
    await closeServer(server);
  }
});
