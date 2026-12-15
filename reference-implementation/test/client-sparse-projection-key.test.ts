// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Core "Effective projection": for a client token the effective projection is the requested fields plus the stream's
 * required fields, and never a field outside the grant. A sparse request therefore still carries the record's key
 * member.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { fetchJson, type JsonObject, startReadFixture } from "./helpers/read-route-fixture.ts";

// `id`, `name` and `full_name` are the stream's required fields; `description` is optional.
const RECORDS = [
  { id: "repo-1", name: "one", full_name: "o/one", description: "first" },
  { id: "repo-2", name: "two", full_name: "o/two", description: "second" },
];
const GRANTED = ["id", "name", "full_name", "description"];

function dataOf(body: JsonObject): JsonObject[] {
  return ((body.data ?? []) as JsonObject[]).map((record) => record.data as JsonObject);
}

test("a sparse list read still carries the record key member; the detail read does too", async () => {
  const fx = await startReadFixture({ grantedFields: GRANTED, records: RECORDS });
  try {
    const list = await fetchJson(`${fx.base}?limit=5&fields=description`, fx.client);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(
      dataOf(list.body).map((data) => Object.keys(data).sort()),
      [
        ["description", "full_name", "id", "name"],
        ["description", "full_name", "id", "name"],
      ],
      "the requested field and the stream's required fields (the key member among them), nothing else"
    );
    const detail = await fetchJson(`${fx.base}/repo-1?fields=description`, fx.client);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.deepEqual(Object.keys(detail.body.data as JsonObject).sort(), ["description", "full_name", "id", "name"]);
    const changes = await fetchJson(`${fx.base}?changes_since=beginning&limit=5&fields=description`, fx.client);
    assert.equal(changes.status, 200, JSON.stringify(changes.body));
    for (const data of dataOf(changes.body)) {
      assert.ok("id" in data, `change feed record carries the key member: ${JSON.stringify(data)}`);
    }
  } finally {
    await fx.close();
  }
});

// The key is added only when the grant covers it: a field outside the grant is never served.
test("a field the grant does not cover is never added to a sparse projection", async () => {
  const { buildEffectiveFilter } = await import("../server/record-expand-helpers.ts");
  const grant = { fields: ["name"], instance_ids: ["cin_x"], name: "repositories" } as never;
  const effective = buildEffectiveFilter(grant, { fields: ["name"] } as never, ["id", "name"]);
  assert.deepEqual(effective.fields, ["name"]);
});
