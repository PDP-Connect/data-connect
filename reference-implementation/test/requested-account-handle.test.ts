// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An app learns an account by the handle in its own grant, and the person reads their own handle in the owner lists.
 * An authorization request that names the account by either handle reaches the person and covers that account. A
 * handle that belongs to another app is unknown, exactly like a made-up one.
 */

import assert from "node:assert/strict";
import "./helpers/configured-console-origin.ts";
import test from "node:test";
import { getDb } from "../server/db.ts";
import { getPairwiseV1Handle, OWNER_READ_CLIENT_ID } from "../server/pairwise-identity.ts";
import {
  closeServer,
  fetchJson,
  hostedMcpAuthorizationDetails,
  mustExist,
  prepareOauthCodeFlow,
  registerAuthCodeClient,
  registerAuthorizedSpotify,
  startOpenTestServer,
} from "./hosted-mcp-oauth.fixture.ts";

type Flow = Parameters<typeof prepareOauthCodeFlow>[0];

async function grantedAccounts(flow: Flow): Promise<string[]> {
  const { code, verifier } = await prepareOauthCodeFlow(flow);
  const reply = await fetchJson(`${flow.asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: flow.client.client_id,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: "https://client.example/callback",
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const [element] = reply.body.authorization_details as { grant: { streams: { instance_ids: string[] }[] } }[];
  return [...new Set(mustExist(element, "one element").grant.streams.flatMap((stream) => stream.instance_ids))];
}

async function consentPage({ asUrl, client, manifest }: Flow, account: string): Promise<{ refused: boolean; status: number }> {
  const url = new URL(`${asUrl}/oauth/authorize`);
  const details = hostedMcpAuthorizationDetails(manifest).map((detail) => ({
    ...detail,
    streams: (detail.streams as Record<string, unknown>[]).map((stream) => ({ ...stream, instance_ids: [account] })),
  }));
  for (const [name, value] of Object.entries({
    authorization_details: JSON.stringify(details),
    client_id: client.client_id,
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
    redirect_uri: "https://client.example/callback",
    response_type: "code",
  })) {
    url.searchParams.set(name, value);
  }
  const authorize = await fetch(url, { redirect: "manual" });
  assert.equal(authorize.status, 302);
  const page = await fetch(new URL(mustExist(authorize.headers.get("location"), "the consent address"), asUrl));
  return { refused: (await page.text()).includes("data-consent-refusal"), status: page.status };
}

test("a request that names an account by a handle the app or the person knows covers that account", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const flow = { asUrl, client, manifest };
    const [handle] = await grantedAccounts(flow);
    const own = mustExist(handle, "the app's handle for the account");
    assert.match(own, /^inst_v1_/);
    assert.deepEqual(await grantedAccounts({ ...flow, instanceIds: [own] }), [own]);

    const row = getDb()
      .prepare("SELECT issuer, subject_id, internal_id FROM pairwise_identity_handles WHERE handle = ?")
      .get(own) as { internal_id: string; issuer: string; subject_id: string };
    const sector = getDb()
      .prepare("SELECT client_sector FROM pairwise_trusted_client_sectors WHERE client_id = ?")
      .get(OWNER_READ_CLIENT_ID) as { client_sector: string };
    const ownerHandle = await getPairwiseV1Handle({
      clientId: OWNER_READ_CLIENT_ID,
      clientSector: sector.client_sector,
      internalId: row.internal_id,
      issuer: row.issuer,
      kind: "instance",
      sourceId: "unused-for-instances",
      subjectId: row.subject_id,
    });
    assert.notEqual(ownerHandle, own);
    assert.deepEqual(await grantedAccounts({ ...flow, instanceIds: [ownerHandle] }), [own], "the reply names the app's own handle");

    const other = await registerAuthCodeClient(asUrl);
    for (const unknown of [own, "inst_v1_nobody"]) {
      assert.deepEqual(await consentPage({ ...flow, client: other }, unknown), { refused: true, status: 200 }, `unknown to another app: ${unknown}`);
    }
    assert.deepEqual(await consentPage(flow, own), { refused: false, status: 200 });
  } finally {
    await closeServer(server);
  }
});
