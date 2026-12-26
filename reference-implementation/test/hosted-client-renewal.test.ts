// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An app that was set up on this server signs in once and keeps reading: it renews its short access by itself, for as
 * long as the person allows it and no longer.
 */

import assert from "node:assert/strict";
import "./helpers/configured-console-origin.ts";
import test from "node:test";
import { accessTokenIdOf } from "../lib/access-token-id.ts";
import { createCimdDocument } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { scopeFor } from "./helpers/scope-for.ts";
import {
  type CloseableTestServer,
  closeServer,
  completeOauthCodeFlow,
  fetchJson,
  mustExist,
  type RegisteredClient,
  registerAuthorizedSpotify,
  stringField,
} from "./hosted-mcp-oauth.fixture.ts";

const PUBLIC_ORIGIN = "https://pdpp.example.test";
const REDIRECT_URI = "http://localhost:1455/callback";
const DAY_MS = 86_400_000;

async function withHostedApp(
  run: (app: { asUrl: string; client: RegisteredClient; read: (token: string) => Promise<number> }) => Promise<void>
): Promise<void> {
  const server = (await startServer({
    asPort: 0,
    asPublicUrl: PUBLIC_ORIGIN,
    dbPath: ":memory:",
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
  })) as CloseableTestServer;
  try {
    const documentId = await createCimdDocument({
      clientName: "Example assistant",
      logoUri: null,
      redirectUris: [REDIRECT_URI],
      scope: scopeFor("owner_local"),
    });
    await run({
      asUrl: `http://localhost:${server.asPort}`,
      client: {
        client_id: `${PUBLIC_ORIGIN}/oauth/client-metadata/${documentId}`,
        metadata: { redirect_uris: [REDIRECT_URI] },
      } as unknown as RegisteredClient,
      read: async (token) =>
        (await fetch(`http://localhost:${server.rsPort}/v1/streams`, { headers: { Authorization: `Bearer ${token}` } })).status,
    });
  } finally {
    await closeServer(server);
  }
}

const refresh = (asUrl: string, client: RegisteredClient, refreshToken: string) =>
  fetchJson(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: client.client_id,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });

const endToken = (token: string) =>
  getDb()
    .prepare("UPDATE tokens SET expires_at = ? WHERE token_id = ?")
    .run(new Date(Date.now() - 60_000).toISOString(), accessTokenIdOf(token));

test("an app set up on this server reads again after its first access has ended", () =>
  withHostedApp(async ({ asUrl, client, read }) => {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const signedIn = await completeOauthCodeFlow({ asUrl, client, manifest });
    const refreshToken = mustExist(signedIn.refreshToken, "the app gets a refresh token");
    assert.equal(await read(signedIn.accessToken), 200);

    endToken(signedIn.accessToken);
    assert.equal(await read(signedIn.accessToken), 401);

    const renewed = await refresh(asUrl, client, refreshToken);
    assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
    assert.equal(await read(stringField(renewed.body, "access_token")), 200);
  }));

test("the renewal ends with the approval", () =>
  withHostedApp(async ({ asUrl, client, read }) => {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const signedIn = await completeOauthCodeFlow({ asUrl, client, manifest });
    const ended = new Date(Date.now() - 60_000).toISOString();
    getDb()
      .prepare("UPDATE grants SET grant_digest = NULL, expires_at = ?, grant_json = json_set(grant_json, '$.expires_at', ?) WHERE grant_id = ?")
      .run(ended, ended, mustExist(signedIn.grantId, "grant id"));

    const refused = await refresh(asUrl, client, mustExist(signedIn.refreshToken, "refresh token"));
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error, "invalid_grant");
    assert.equal(await read(signedIn.accessToken), 401);
  }));

test("a token from before the app could renew stays as it is", () =>
  withHostedApp(async ({ asUrl, client, read }) => {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const signedIn = await completeOauthCodeFlow({ asUrl, client, manifest });
    // The row an app with the older document holds: no end and no renewal.
    getDb()
      .prepare("UPDATE tokens SET expires_at = NULL, refresh_family_id = NULL, created_at = ? WHERE token_id = ?")
      .run(new Date(Date.now() - 400 * DAY_MS).toISOString(), accessTokenIdOf(signedIn.accessToken));
    assert.equal(await read(signedIn.accessToken), 200);
    await completeOauthCodeFlow({ asUrl, client, manifest });
    assert.equal(await read(signedIn.accessToken), 200, "a later sign-in of the same app does not change it");
  }));
