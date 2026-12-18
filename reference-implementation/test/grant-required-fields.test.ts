// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Core Sections 5-7 and "Effective projection": the AS freezes each stream's schema-required set into the issued
 * StreamGrant as `required_fields`, and a client read always serves it. A grant stored before the member existed
 * reads exactly as it did.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { getDb } from "../server/db.ts";
import { introspectionHeaders } from "./helpers/introspection.ts";
import { fetchJson, type JsonObject, narrowGithubRequiredFields, startReadFixture } from "./helpers/read-route-fixture.ts";

// `id`, `name` and `full_name` are the github `repositories` stream's schema-required fields.
const REQUIRED = ["id", "name", "full_name"];
const RECORDS = [
  { id: "repo-1", name: "one", full_name: "o/one", description: "first" },
  { id: "repo-2", name: "two", full_name: "o/two", description: "second" },
];

function dataOf(body: JsonObject): JsonObject[] {
  return ((body.data ?? []) as JsonObject[]).map((record) => record.data as JsonObject);
}

function streamGrant(grant: JsonObject): JsonObject {
  return (grant.streams as JsonObject[]).find((stream) => stream.name === "repositories") as JsonObject;
}

test("an issued grant freezes the stream's schema-required set as required_fields, inside fields", async () => {
  const fx = await startReadFixture({ grantedFields: ["description"], records: RECORDS });
  try {
    const stream = streamGrant(fx.grant);
    assert.deepEqual([...(stream.required_fields as string[])].sort(), [...REQUIRED].sort());
    for (const field of stream.required_fields as string[]) {
      assert.ok((stream.fields as string[]).includes(field), `required field ${field} is in fields`);
    }
  } finally {
    await fx.close();
  }
});

test("introspection hands the resource server the same required_fields the client was issued", async () => {
  const fx = await startReadFixture({ grantedFields: ["description"], records: RECORDS });
  try {
    const { body, status } = await fetchJson(`${fx.asUrl}/introspect`, {
      body: JSON.stringify({ token: fx.token }),
      headers: introspectionHeaders(),
      method: "POST",
    });
    assert.equal(status, 200, JSON.stringify(body));
    const detail = (body.authorization_details as JsonObject[])[0] as JsonObject;
    assert.deepEqual(streamGrant(detail).required_fields, streamGrant(fx.grant).required_fields);
  } finally {
    await fx.close();
  }
});

test("a sparse read under a grant with required_fields returns them, on list, detail and changes", async () => {
  const fx = await startReadFixture({ grantedFields: ["description"], records: RECORDS });
  try {
    const list = await fetchJson(`${fx.base}?limit=5&fields=description`, fx.client);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    for (const data of dataOf(list.body)) {
      assert.deepEqual(Object.keys(data).sort(), ["description", "full_name", "id", "name"]);
    }
    const detail = await fetchJson(`${fx.base}/repo-1?fields=description`, fx.client);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.deepEqual(Object.keys(detail.body.data as JsonObject).sort(), ["description", "full_name", "id", "name"]);
    const changes = await fetchJson(`${fx.base}?changes_since=beginning&limit=5&fields=description`, fx.client);
    assert.equal(changes.status, 200, JSON.stringify(changes.body));
    for (const data of dataOf(changes.body)) {
      assert.ok("id" in data && "name" in data && "full_name" in data, JSON.stringify(data));
    }
  } finally {
    await fx.close();
  }
});

test("changing the declaration after issuance does not change what a grant's reads carry", async () => {
  const fx = await startReadFixture({ grantedFields: ["description"], records: RECORDS });
  try {
    const before = [...(streamGrant(fx.grant).required_fields as string[])].sort();
    await narrowGithubRequiredFields(fx.asUrl);
    // The declaration really changed: an owner read, which uses the current declaration, now adds only `id`.
    const owner = await fetchJson(`${fx.base}?limit=5&fields=description&${fx.ownerScope}`, fx.owner);
    assert.equal(owner.status, 200, JSON.stringify(owner.body));
    for (const data of dataOf(owner.body)) {
      assert.deepEqual(Object.keys(data).sort(), ["description", "id"]);
    }
    const list = await fetchJson(`${fx.base}?limit=5&fields=description`, fx.client);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    for (const data of dataOf(list.body)) {
      assert.deepEqual(Object.keys(data).sort(), [...before, "description"].sort());
    }
  } finally {
    await fx.close();
  }
});

// A grant stored before `required_fields` existed keeps reading as today (Departure for approval, option (c)).
test("a stored grant without required_fields reads as before: a sparse read returns only what was asked", async () => {
  const fx = await startReadFixture({ grantedFields: ["description"], records: RECORDS });
  try {
    await stripRequiredFieldsFromStoredGrant(fx.grantId);
    const list = await fetchJson(`${fx.base}?limit=5&fields=description`, fx.client);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    for (const data of dataOf(list.body)) {
      assert.deepEqual(Object.keys(data), ["description"]);
    }
  } finally {
    await fx.close();
  }
});

async function stripRequiredFieldsFromStoredGrant(grantId: string): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      `UPDATE grants SET grant_json = jsonb_set(grant_json, '{streams}',
         (SELECT jsonb_agg(stream - 'required_fields') FROM jsonb_array_elements(grant_json->'streams') AS stream))
       WHERE grant_id = $1`,
      [grantId]
    );
    return;
  }
  const row = getDb().prepare("SELECT grant_json FROM grants WHERE grant_id = ?").get(grantId) as { grant_json: string };
  const grant = JSON.parse(row.grant_json) as JsonObject;
  for (const stream of grant.streams as JsonObject[]) {
    delete stream.required_fields;
  }
  getDb().prepare("UPDATE grants SET grant_json = ? WHERE grant_id = ?").run(JSON.stringify(grant), grantId);
}
