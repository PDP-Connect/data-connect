// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Core "Stream metadata": for a client token the response is a closed projection of the granted stream and its frozen
 * grant facts. The stream's current primary key, field capabilities and expansion capabilities belong to the owner's
 * whole-document response, and a client response does not carry them.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { fetchJson, type JsonObject, startReadFixture } from "./helpers/read-route-fixture.ts";

const RECORDS = [{ id: "repo-1", name: "one", full_name: "o/one", description: "first" }];
const GRANTED = ["id", "name", "full_name"];
const CURRENT_DECLARATION_MEMBERS = ["primary_key", "field_capabilities", "expand_capabilities"];

test("client stream metadata is a closed projection; the owner's stays whole", async () => {
  const fx = await startReadFixture({ grantedFields: GRANTED, records: RECORDS });
  try {
    const url = `${fx.rsUrl}/v1/streams/repositories`;
    const client = await fetchJson(url, fx.client);
    assert.equal(client.status, 200, JSON.stringify(client.body));
    for (const member of CURRENT_DECLARATION_MEMBERS) {
      assert.equal(member in client.body, false, `client metadata must not carry ${member}: ${JSON.stringify(Object.keys(client.body))}`);
    }
    assert.equal(client.body.name, "repositories");
    assert.deepEqual(Object.keys((client.body.schema as JsonObject).properties as JsonObject).sort(), [...GRANTED].sort());
    assert.ok(Array.isArray(client.body.instance_ids), "the frozen grant facts stay");

    const owner = await fetchJson(`${url}?${fx.ownerScope}`, fx.owner);
    assert.equal(owner.status, 200, JSON.stringify(owner.body));
    for (const member of CURRENT_DECLARATION_MEMBERS) {
      assert.ok(member in owner.body, `owner metadata keeps ${member}`);
    }

    // `GET /v1/schema` is its own document and still describes capabilities per stream.
    const schema = await fetchJson(`${fx.rsUrl}/v1/schema`, fx.client);
    assert.equal(schema.status, 200, JSON.stringify(schema.body));
    assert.match(JSON.stringify(schema.body), /field_capabilities/);
  } finally {
    await fx.close();
  }
});
