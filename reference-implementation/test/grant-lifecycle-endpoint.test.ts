// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The grant lifecycle operation on a running server (Core section 7): an app asks what became of its grant with any token
 * it was issued, learns when it must delete the data, and ends the grant or reports with a token that is still current.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { accessTokenIdOf } from "../lib/access-token-id.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { startServer } from "../server/index.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { makeDefaultAccountConnectorInstanceId } from "../server/stores/connector-instance-store.ts";
import { accessTokenFor, forgetHeldAccessTokensForTests } from "../server/stores/access-token-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

type JsonObject = Record<string, unknown>;

const CONNECTOR_ID = "https://registry.pdpp.dev/connectors/github";
const STREAM = "repositories";
const OWNER_SUBJECT = "owner_local";

async function fetchJson(url: string, opts: RequestInit = {}): Promise<{ body: JsonObject; status: number }> {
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

async function issueGrant(asUrl: string): Promise<{ grantId: string; token: string }> {
  const { body: par } = await fetchJson(`${asUrl}/oauth/par`, {
    body: JSON.stringify({
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/assist_export",
          purpose_description: "grant lifecycle test",
          source: { id: CONNECTOR_ID, kind: "connector" },
          streams: [{ fields: ["id", "name"], name: STREAM }],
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
  return { grantId: String(approved.grant_id), token: String(approved.token) };
}

async function loadGithubManifest(): Promise<JsonObject> {
  const path = new URL("../fixtures/seed-manifests/github.json", import.meta.url);
  return JSON.parse(await readFile(path, "utf8")) as JsonObject;
}

const databaseUrl = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

for (const storage of ["sqlite", "postgres"] as const) {
  const skip = storage === "postgres" && !databaseUrl ? "PDPP_TEST_POSTGRES_URL unset" : false;
  test(`an app learns how its grant ended and when it must stop using the data (${storage})`, { skip }, () =>
    lifecycleOfTwoGrants(storage === "postgres" ? { databaseUrl: databaseUrl as string, storageBackend: "postgres" } : {}));
}

async function lifecycleOfTwoGrants(storage: { databaseUrl?: string; storageBackend?: "postgres" }): Promise<void> {
  const server = await startServer({
    ...storage,
    ownerAuthSubjectId: OWNER_SUBJECT,
    asPort: 0,
    dbPath: ":memory:",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const registered = await fetch(`${asUrl}/connectors`, {
      body: JSON.stringify(await loadGithubManifest()),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(registered.status, 201);
    const ownerToken = await issueOwnerToken(asUrl, OWNER_SUBJECT);
    await seedDefaultGrantInstance(CONNECTOR_ID, OWNER_SUBJECT);

    const { body: metadata } = await fetchJson(`${asUrl}/.well-known/oauth-authorization-server`);
    const endpoint = String(metadata.pdpp_grant_lifecycle_endpoint);
    assert.equal(new URL(endpoint).pathname, "/oauth/grant-lifecycle");
    const ask = async (form: Record<string, string>) => {
      const response = await fetch(`${asUrl}/oauth/grant-lifecycle`, { body: new URLSearchParams(form), method: "POST" });
      assert.equal(response.headers.get("cache-control"), "no-store");
      const body = (await response.json()) as JsonObject;
      return { body, entry: (body.grants as JsonObject[] | undefined)?.[0] ?? {}, status: response.status };
    };

    const kept = await issueGrant(asUrl);
    const erased = await issueGrant(asUrl);
    const active = await ask({ grant_id: kept.grantId, token: kept.token });
    assert.equal(active.status, 200, JSON.stringify(active.body));
    assert.deepEqual([active.entry.read_state, active.entry.held_data, active.entry.erasure], ["active", "permitted", undefined]);

    // A token delivered again after a restart gets the answers of the first one.
    forgetHeldAccessTokensForTests();
    const [keptAgain, erasedAgain] = [await accessTokenFor(accessTokenIdOf(kept.token)), await accessTokenFor(accessTokenIdOf(erased.token))];
    assert.notEqual(keptAgain, kept.token);
    assert.equal((await ask({ grant_id: kept.grantId, token: keptAgain })).entry.read_state, "active");

    // A grant this token does not cover and one that does not exist answer alike.
    const uncovered = await ask({ grant_id: erased.grantId, token: kept.token });
    const unknown = await ask({ grant_id: "grant_unknown", token: kept.token });
    assert.deepEqual(uncovered.entry, { error: "invalid_grant", grant_id: erased.grantId });
    assert.deepEqual(unknown.entry, { error: "invalid_grant", grant_id: "grant_unknown" });
    assert.deepEqual([uncovered.status, unknown.status], [200, 200]);

    assert.equal((await ask({ grant_id: kept.grantId, token: "never-issued" })).status, 401);
    assert.equal((await ask({ client_id: "another-app", grant_id: kept.grantId, token: kept.token })).status, 401);
    assert.equal((await ask({ grant_id: kept.grantId })).status, 400);

    // The owner ends one grant and asks for deletion. The ended token still learns that, and can no longer write.
    const revoked = await fetch(`${asUrl}/grants/${erased.grantId}/revoke`, {
      body: JSON.stringify({ pdpp_disposition: "delete" }),
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(revoked.status, 200, await revoked.text());
    const told = await ask({ grant_id: erased.grantId, token: erased.token });
    assert.deepEqual([told.entry.read_state, told.entry.held_data], ["revoked", "erase"], JSON.stringify(told.body));
    const erasure = told.entry.erasure as Record<string, string>;
    assert.equal(Date.parse(erasure.stop_use_by ?? "") - Date.parse(erasure.effective_at ?? ""), 48 * 60 * 60 * 1000);
    const again = await ask({ grant_id: erased.grantId, token: erased.token });
    assert.deepEqual([again.entry.ended_at, again.entry.erasure], [told.entry.ended_at, erasure], "a repeated question gets the same ending");
    const toldAgain = await ask({ grant_id: erased.grantId, token: erasedAgain });
    assert.deepEqual([toldAgain.entry.ended_at, toldAgain.entry.erasure], [told.entry.ended_at, erasure], "a token delivered again gets the same ending");
    const lateReport = await ask({
      grant_id: erased.grantId,
      instruction_id: String(erasure.instruction_id),
      report: "received",
      reported_at: new Date(Date.now() - 1000).toISOString(),
      token: erased.token,
    });
    assert.deepEqual(lateReport.entry, { error: "current_authentication_required", grant_id: erased.grantId });

    // A report names the instruction it answers; the app then ends its own grant with a deletion.
    const wrong = await ask({
      grant_id: kept.grantId,
      instruction_id: "ers_other",
      report: "received",
      reported_at: new Date(Date.now() - 1000).toISOString(),
      token: kept.token,
    });
    assert.deepEqual(wrong.entry, { error: "invalid_instruction", grant_id: kept.grantId });
    const reportedAt = new Date(Date.now() - 1000).toISOString();
    const ended = await ask({ grant_id: kept.grantId, pdpp_disposition: "delete", reported_at: reportedAt, token: kept.token });
    assert.deepEqual([ended.entry.read_state, ended.entry.held_data], ["revoked", "erase"], JSON.stringify(ended.body));
    assert.ok(
      Date.parse(String(ended.entry.assessed_at)) >= Date.parse(String(ended.entry.ended_at)),
      "the answer that ends a grant is assessed no earlier than that ending"
    );
    const afterwards = await ask({ grant_id: kept.grantId, token: kept.token });
    assert.deepEqual([afterwards.entry.ended_at, afterwards.entry.erasure], [ended.entry.ended_at, ended.entry.erasure]);

    // The owner sees how far each request to delete got, and a deletion date only once the app has reported receipt.
    const { body: list } = await fetchJson(`${asUrl}/_ref/grants?limit=100`, { headers: { Authorization: `Bearer ${ownerToken}` } });
    const seen = new Map((list.data as JsonObject[]).map((row) => [row.grant_id, (row.lifecycle as JsonObject).erasure as JsonObject]));
    const received = seen.get(kept.grantId);
    assert.deepEqual([received?.latest_stage, received?.receipt_reported_at], ["receipt_reported", reportedAt], JSON.stringify(list));
    assert.ok(Date.parse(String(received?.receipt_recorded_at)) >= Date.parse(reportedAt));
    assert.equal(Date.parse(String(received?.deletion_due_by)) - Date.parse(reportedAt), 30 * 24 * 60 * 60 * 1000);
    const sent = seen.get(erased.grantId);
    assert.deepEqual([sent?.latest_stage, sent?.receipt_recorded_at, sent?.deletion_due_by], ["sent", null, null]);
  } finally {
    await closeTestServer(server);
  }
}
