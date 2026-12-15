// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A running reference server with the github connector registered, records ingested through the owner route, and
 * one client grant over its `repositories` stream. Tests that need a real read route (not a function call) use it.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { canonicalConnectorKey } from "../../server/connector-key.ts";
import { startServer } from "../../server/index.ts";
import { createRequestConnectorInstanceStore } from "../../server/request-store-factories.ts";
import { makeDefaultAccountConnectorInstanceId } from "../../server/stores/connector-instance-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "../fixtures/demo-clients.ts";
import { closeTestServer } from "./close-test-server.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./introspection-test-credentials.ts";

export type JsonObject = Record<string, unknown>;

export const CONNECTOR_ID = "https://registry.pdpp.dev/connectors/github";
export const STREAM = "repositories";
const OWNER_SUBJECT = "read_route_fixture_owner";

export async function fetchJson(url: string, opts: RequestInit = {}): Promise<{ body: JsonObject; status: number }> {
  const resp = await fetch(url, opts);
  const text = await resp.text();
  return { body: (text ? JSON.parse(text) : {}) as JsonObject, status: resp.status };
}

async function issueOwnerToken(asUrl: string, subjectId: string): Promise<string> {
  const clientId = "longview";
  const { body: device } = await fetchJson(`${asUrl}/oauth/device_authorization`, {
    body: new URLSearchParams({ client_id: clientId }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  await fetch(`${asUrl}/device/approve`, {
    body: new URLSearchParams({ subject_id: subjectId, user_code: String(device.user_code) }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  const { body: tokenBody } = await fetchJson(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: clientId,
      device_code: String(device.device_code),
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  return String(tokenBody.access_token);
}

async function seedDefaultGrantInstance(connectorId: string, ownerSubjectId: string): Promise<void> {
  const store = createRequestConnectorInstanceStore();
  const connectorKey = canonicalConnectorKey(connectorId) ?? connectorId;
  const connectorInstanceId = makeDefaultAccountConnectorInstanceId(ownerSubjectId, connectorKey);
  if (await store.get(connectorInstanceId)) {
    return;
  }
  const now = new Date().toISOString();
  await store.upsert({
    connectorId: connectorKey,
    connectorInstanceId,
    createdAt: now,
    displayName: "GitHub",
    ownerSubjectId,
    sourceBinding: { fixture: "served-instance-id-default-account" },
    sourceBindingKey: connectorInstanceId,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
}

async function ingestNdjson(rsUrl: string, ownerToken: string, lines: JsonObject[]): Promise<void> {
  const resp = await fetch(`${rsUrl}/v1/ingest/${STREAM}?connector_id=${encodeURIComponent(CONNECTOR_ID)}`, {
    body: lines.map((line) => JSON.stringify(line)).join("\n"),
    headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/x-ndjson" },
    method: "POST",
  });
  assert.equal(resp.status, 200, `ingest ${STREAM} ok`);
}

async function issueClientGrant(asUrl: string, fields: string[]): Promise<{ grant: JsonObject; token: string }> {
  const { body: par } = await fetchJson(`${asUrl}/oauth/par`, {
    body: JSON.stringify({
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/assist_export",
          purpose_description: "record key path test",
          source: { id: CONNECTOR_ID, kind: "connector" },
          streams: [{ fields, name: STREAM }],
          type: "https://pdpp.dev/data-access",
        },
      ],
      client_id: "longview",
    }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  const { body: review } = await fetchJson(`${asUrl}/consent/review`, {
    body: JSON.stringify({ request_uri: par.request_uri, subject_id: OWNER_SUBJECT }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  const { body: approved, status } = await fetchJson(`${asUrl}/consent/approve`, {
    body: JSON.stringify({
      approval_review_revision: review.approval_review_revision,
      confirm_reviewed_decision: "1", request_uri: par.request_uri,
    }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(status, 200, JSON.stringify(approved));
  return { grant: approved.grant as JsonObject, token: String(approved.token) };
}



export interface ReadFixture {
  readonly asUrl: string;
  readonly rsUrl: string;
  readonly base: string;
  readonly client: { headers: { Authorization: string } };
  readonly grant: JsonObject;
  readonly grantId: string;
  readonly token: string;
  readonly owner: { headers: { Authorization: string } };
  readonly ownerScope: string;
  readonly close: () => Promise<void>;
}

/** Start the server, ingest `records` into `repositories`, and approve a client grant for `grantedFields`. */
export async function startReadFixture(options: {
  readonly grantedFields: string[];
  readonly records: JsonObject[];
}): Promise<ReadFixture> {
  const server = await startServer({
    ownerAuthSubjectId: OWNER_SUBJECT,
    asPort: 0,
    dbPath: ":memory:",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  try {
    const regResp = await fetch(`${asUrl}/connectors`, {
      body: JSON.stringify(await loadGithubManifest()),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(regResp.status, 201, "register github connector");
    const ownerToken = await issueOwnerToken(asUrl, OWNER_SUBJECT);
    await seedDefaultGrantInstance(CONNECTOR_ID, OWNER_SUBJECT);
    await ingestNdjson(
      rsUrl,
      ownerToken,
      options.records.map((data) => ({ data, emitted_at: "2026-01-01T00:00:00Z", key: String(data.id) }))
    );
    const issued = await issueClientGrant(asUrl, options.grantedFields);
    const clientToken = issued.token;
    return {
      asUrl,
      base: `${rsUrl}/v1/streams/${STREAM}/records`,
      client: { headers: { Authorization: `Bearer ${clientToken}` } },
      grant: issued.grant,
      grantId: String(issued.grant.grant_id),
      token: clientToken,
      close: () => closeTestServer(server),
      owner: { headers: { Authorization: `Bearer ${ownerToken}` } },
      ownerScope: `connector_id=${encodeURIComponent(CONNECTOR_ID)}`,
      rsUrl,
    };
  } catch (error) {
    await closeTestServer(server);
    throw error;
  }
}

async function loadGithubManifest(): Promise<JsonObject> {
  const path = new URL("../../fixtures/seed-manifests/github.json", import.meta.url);
  return JSON.parse(await readFile(path, "utf8")) as JsonObject;
}

/** Register the github connector again with `repositories` requiring only `id`: a later declaration revision. */
export async function narrowGithubRequiredFields(asUrl: string): Promise<void> {
  const manifest = await loadGithubManifest();
  const streams = manifest.streams as JsonObject[];
  const repositories = streams.find((stream) => stream.name === STREAM) as JsonObject;
  (repositories.schema as JsonObject).required = ["id"];
  manifest.version = `${String(manifest.version ?? "0.0.0")}-narrowed`;
  const resp = await fetch(`${asUrl}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.ok(resp.status === 200 || resp.status === 201, `re-register narrowed declaration: ${resp.status} ${await resp.text()}`);
}
