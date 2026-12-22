// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A record key in a request path is the percent-encoded canonical key string, decoded exactly once (Core, "single
 * record"). Whatever the key holds, every route that takes it reads, deletes and windows the record stored under that
 * exact key, never another record and never a 500.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { canonicalConnectorKey } from "../server/connector-key.ts";
import { startServer } from "../server/index.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { makeDefaultAccountConnectorInstanceId } from "../server/stores/connector-instance-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";

type JsonObject = Record<string, unknown>;

const CONNECTOR_ID = "https://registry.pdpp.dev/connectors/github";
const STREAM = "repositories";
const OWNER_SUBJECT = "record_key_path_owner";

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

async function ingestNdjson(rsUrl: string, ownerToken: string, lines: JsonObject[]): Promise<void> {
  const resp = await fetch(`${rsUrl}/v1/ingest/${STREAM}?connector_id=${encodeURIComponent(CONNECTOR_ID)}`, {
    body: lines.map((line) => JSON.stringify(line)).join("\n"),
    headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/x-ndjson" },
    method: "POST",
  });
  assert.equal(resp.status, 200, `ingest ${STREAM} ok`);
}

async function issueClientToken(asUrl: string): Promise<string> {
  const { body: par } = await fetchJson(`${asUrl}/oauth/par`, {
    body: JSON.stringify({
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/assist_export",
          purpose_description: "record key path test",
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
  return String(approved.token);
}


// Keys a person's data can hold: a bare percent, a slash, reserved URL characters with a space and an accent, and the
// literal text of another key's encoding.
const KEYS = ["x%y", "a/b", "change-probe/%?# é", "change-probe%2F%25%3F%23%20%C3%A9", "100%", "%41"];

test("a record key is decoded once in the path: each key reads, windows and deletes only itself", async () => {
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
      KEYS.map((key) => ({ data: { id: key, name: `name of ${key}` }, emitted_at: "2026-01-01T00:00:00Z", key }))
    );
    const clientToken = await issueClientToken(asUrl);
    const client = { headers: { Authorization: `Bearer ${clientToken}` } };
    const owner = { headers: { Authorization: `Bearer ${ownerToken}` } };
    const base = `${rsUrl}/v1/streams/${STREAM}/records`;
    const ownerScope = `connector_id=${encodeURIComponent(CONNECTOR_ID)}`;

    for (const key of KEYS) {
      const path = `${base}/${encodeURIComponent(key)}`;
      const detail = await fetchJson(path, client);
      assert.equal(detail.status, 200, `detail of ${JSON.stringify(key)}: ${JSON.stringify(detail.body)}`);
      assert.equal((detail.body.data as JsonObject).id, key, `detail of ${JSON.stringify(key)} answers that record`);

      const ownerDetail = await fetchJson(`${path}?${ownerScope}`, owner);
      assert.equal(ownerDetail.status, 200, `owner detail of ${JSON.stringify(key)}: ${JSON.stringify(ownerDetail.body)}`);
      assert.equal((ownerDetail.body.data as JsonObject).id, key);

      const window = await fetchJson(`${path}/field-window?field=name`, client);
      assert.ok(window.status < 500, `field window of ${JSON.stringify(key)}: ${window.status} ${JSON.stringify(window.body)}`);
      if (window.status === 200) {
        assert.match(JSON.stringify(window.body), new RegExp(`name of ${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      }
    }

    // Round trip: every id a list returns is the key the detail route takes after one encoding.
    const list = await fetchJson(base, client);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const listedIds = (list.body.data as JsonObject[]).map((record) => String(record.id ?? (record.data as JsonObject).id));
    assert.deepEqual([...listedIds].sort(), [...KEYS].sort());
    for (const listedId of listedIds) {
      const roundTrip = await fetchJson(`${base}/${encodeURIComponent(listedId)}`, client);
      assert.equal(roundTrip.status, 200, `list id ${JSON.stringify(listedId)} reads back: ${JSON.stringify(roundTrip.body)}`);
      assert.equal((roundTrip.body.data as JsonObject).id, listedId);
    }

    // The request is checked before the lookup: a bad field, or a view (which a single read does not take), is 400 even
    // when the row does not exist; a valid request for a missing row is 404.
    const missingPath = `${base}/${encodeURIComponent("no/such %key é")}?${ownerScope}`;
    const badField = await fetchJson(`${missingPath}&fields=id,nope_field`, owner);
    assert.equal(badField.status, 400, JSON.stringify(badField.body));
    assert.equal((badField.body.error as JsonObject).code, "unknown_field");
    const badView = await fetchJson(`${missingPath}&view=nope_view`, owner);
    assert.equal(badView.status, 400, JSON.stringify(badView.body));
    assert.equal((badView.body.error as JsonObject).code, "invalid_request");
    const validMissing = await fetchJson(`${missingPath}&fields=id,name`, owner);
    assert.equal(validMissing.status, 404, JSON.stringify(validMissing.body));

    // A key that is written as the literal text of another key's encoding is a different record: asking for it
    // never answers the other one, and an encoded text that no record holds is not found.
    const missing = await fetchJson(`${base}/${encodeURIComponent("never%2Fstored")}`, client);
    assert.equal(missing.status, 404, JSON.stringify(missing.body));

    // Delete removes exactly the named key and no other.
    const target = "change-probe/%?# é";
    const deleted = await fetch(`${base}/${encodeURIComponent(target)}?${ownerScope}`, { ...owner, method: "DELETE" });
    assert.ok(deleted.status < 300, `delete answered ${deleted.status}: ${await deleted.text()}`);
    const gone = await fetchJson(`${base}/${encodeURIComponent(target)}`, client);
    assert.equal(gone.status, 404);
    for (const key of KEYS.filter((other) => other !== target)) {
      const still = await fetchJson(`${base}/${encodeURIComponent(key)}`, client);
      assert.equal(still.status, 200, `${JSON.stringify(key)} survives the delete of another key`);
    }
  } finally {
    await closeTestServer(server);
  }
});

async function loadGithubManifest(): Promise<JsonObject> {
  const path = new URL("../fixtures/seed-manifests/github.json", import.meta.url);
  return JSON.parse(await readFile(path, "utf8")) as JsonObject;
}

test("a compound primary key round-trips from list id to detail read", async () => {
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
    const manifest = await loadGithubManifest();
    const stream = (manifest.streams as JsonObject[]).find((entry) => entry.name === STREAM) as JsonObject;
    stream.primary_key = ["id", "name"];
    const regResp = await fetch(`${asUrl}/connectors`, {
      body: JSON.stringify(manifest),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(regResp.status, 201, "register compound-key connector");
    const ownerToken = await issueOwnerToken(asUrl, OWNER_SUBJECT);
    await seedDefaultGrantInstance(CONNECTOR_ID, OWNER_SUBJECT);
    await ingestNdjson(rsUrl, ownerToken, [
      { data: { id: "a/b", name: "x% é" }, emitted_at: "2026-01-01T00:00:00Z", key: ["a/b", "x% é"] },
    ]);
    const owner = { headers: { Authorization: `Bearer ${ownerToken}` } };
    const base = `${rsUrl}/v1/streams/${STREAM}/records`;
    const ownerScope = `connector_id=${encodeURIComponent(CONNECTOR_ID)}`;
    const list = await fetchJson(`${base}?${ownerScope}`, owner);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const listed = (list.body.data as JsonObject[])[0];
    assert.ok(listed);
    const listedId = String(listed.id ?? (listed.data as JsonObject).id);
    assert.equal(listedId, JSON.stringify(["a/b", "x% é"]));
    const detail = await fetchJson(`${base}/${encodeURIComponent(listedId)}?${ownerScope}`, owner);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal((detail.body.data as JsonObject).id, "a/b");
    assert.equal((detail.body.data as JsonObject).name, "x% é");
  } finally {
    await closeTestServer(server);
  }
});
