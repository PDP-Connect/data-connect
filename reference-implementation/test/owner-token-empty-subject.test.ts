// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An owner token whose stored person is empty must not read as the install owner.
 * `tokens.subject_id` is NOT NULL, so the empty string is the way a row names no person; the scope
 * makers turn it into `owner_local`. The resource server's own introspection check refuses such a token
 * today; introspection itself must not report it active, so no other caller can take it for the install
 * owner. The valid-token control keeps this test from passing by refusing every owner token.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { introspect, issueOwnerToken } from "../server/auth.ts";
import { startServer } from "../server/index.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";

const CONNECTOR_ID = "owner-token-subject-fixture";
const OWNER_SUBJECT_ID = "owner_local";

const MANIFEST = {
  connector_id: CONNECTOR_ID,
  display_name: "Owner token subject fixture",
  manifest_uri: `https://implementations.example/connectors/${CONNECTOR_ID}`,
  protocol_version: "0.1.0",
  source_declaration: {
    declaration_version: `${CONNECTOR_ID}-declaration-v1`,
    display: { name: "Owner token subject fixture" },
    protocol_version: "0.1.0",
    publisher: { id: "https://pdpp.dev/reference-implementation/tests" },
    source: { id: `https://registry.pdpp.dev/connectors/${CONNECTOR_ID}`, kind: "connector" },
    streams: [] as unknown[],
  },
  streams: [
    {
      consent_time_field: "source_created_at",
      cursor_field: "source_created_at",
      name: "notes",
      primary_key: ["id"],
      schema: {
        properties: {
          id: { type: "string" },
          source_created_at: { format: "date-time", type: "string" },
          title: { type: "string" },
        },
        required: ["id", "title"],
        type: "object",
      },
      selection: { fields: true, resources: false },
      semantics: "append_only",
    },
  ],
  version: "1.0.0",
};
MANIFEST.source_declaration.streams = MANIFEST.streams;

async function issueDeviceOwnerToken(asUrl: string): Promise<string> {
  const clientId = "cli_longview";
  const device = (await (
    await fetch(`${asUrl}/oauth/device_authorization`, {
      body: new URLSearchParams({ client_id: clientId }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    })
  ).json()) as { device_code: string; user_code: string };
  await fetch(`${asUrl}/device/approve`, {
    body: new URLSearchParams({ subject_id: OWNER_SUBJECT_ID, user_code: device.user_code }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  const token = (await (
    await fetch(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: clientId,
        device_code: device.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    })
  ).json()) as { access_token?: string };
  assert.ok(token.access_token, "the device exchange issues an owner token");
  return token.access_token;
}

test("an owner token stored with an empty subject is not active and gets 401 on a records read; a normal owner token still reads its own data", async () => {
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  try {
    const registered = await fetch(`${asUrl}/connectors`, {
      body: JSON.stringify(MANIFEST),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(registered.status, 201, await registered.clone().text());
    await createRequestConnectorInstanceStore().ensureDefaultAccountConnection({
      connectorId: CONNECTOR_ID,
      displayName: "Owner token subject fixture account",
      now: new Date().toISOString(),
      ownerSubjectId: OWNER_SUBJECT_ID,
    });
    const ownerToken = await issueDeviceOwnerToken(asUrl);
    const ingested = await fetch(`${rsUrl}/v1/ingest/notes?connector_id=${CONNECTOR_ID}`, {
      body: JSON.stringify({
        data: { id: "n1", source_created_at: "2026-04-01T00:00:00Z", title: "the install owner's note" },
        emitted_at: "2026-04-01T00:00:00Z",
        key: "n1",
      }),
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/x-ndjson" },
      method: "POST",
    });
    assert.equal(ingested.status, 200, await ingested.clone().text());

    const readUrl = `${rsUrl}/v1/streams/notes/records?connector_id=${CONNECTOR_ID}`;
    const own = await fetch(readUrl, { headers: { Authorization: `Bearer ${ownerToken}` } });
    const ownBody = (await own.json()) as { data?: { id?: string }[] };
    assert.equal(own.status, 200, JSON.stringify(ownBody));
    assert.deepEqual(
      ownBody.data?.map((record) => record.id),
      ["n1"]
    );

    const noPerson = await issueOwnerToken("");
    // The resource server's own context check already refuses this token, so the read stays 401 either way.
    // Introspection is the layer this change closes: it reported the token active.
    assert.equal((await introspect(noPerson)).active, false, "an owner token with no person is not an active credential");
    const normal = await introspect(ownerToken);
    assert.equal(normal.active, true);
    assert.equal(normal.subject_id, OWNER_SUBJECT_ID);
    const refused = await fetch(readUrl, { headers: { Authorization: `Bearer ${noPerson}` } });
    const refusedBody = await refused.text();
    assert.equal(refused.status, 401, refusedBody);
    assert.ok(!refusedBody.includes("the install owner's note"), "the install owner's records stay out of the response");
  } finally {
    server.asServer.closeAllConnections();
    server.rsServer.closeAllConnections();
    await Promise.allSettled([
      new Promise((resolve) => server.asServer.close(resolve)),
      new Promise((resolve) => server.rsServer.close(resolve)),
    ]);
  }
});
