// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An app cannot ask for linked records. Core: "Client-token requests that contain `expand[]` or `expand_limit[...]`
 * MUST be rejected with HTTP 400 `invalid_request` before the RS consults current SourceDeclaration".
 */

import assert from "node:assert/strict";
import test from "node:test";

import { CLIENT_TOKEN, CONNECTOR_ID, makeFixture } from "./helpers/pairwise-rs-read-fixture.ts";

const LIST = "/v1/streams/parents/records";
const EXPANSIONS = [
  "expand=children",
  "expand[]=children",
  "expand[0]=children",
  "expand[children]=1",
  "expand%5B%5D=children",
  "expand=",
  "expand=undeclared",
  "expand_limit[children]=3",
  "expand_limit%5Bchildren%5D=3",
  "expand_limit=3",
  "expand[]=children&expand_limit[children]=3",
];

test("an app gets no linked records, whether its grant shows the link or not", async (t) => {
  const fx = await makeFixture(t);
  const owner = await fx.owner(`${LIST}?connector_id=${CONNECTOR_ID}&expand[]=children`);
  assert.equal(owner.status, 200, owner.text);
  assert.ok(owner.text.includes("child application data"), "the owner does get the linked record");

  const refuses = async () => {
    for (const path of [LIST, `${LIST}/parent-a`]) {
      for (const expansion of EXPANSIONS) {
        const reply = await fx.client(`${path}?${expansion}`);
        const label = `${path}?${expansion}: ${reply.text}`;
        assert.equal(reply.status, 400, label);
        assert.equal((reply.body.error as { code: string }).code, "invalid_request", label);
        assert.equal(reply.text.includes("child"), false, label);
      }
    }
    const changes = await fx.client(`${LIST}?changes_since=beginning&expand[]=children`);
    assert.equal(changes.status, 400, changes.text);
  };
  await refuses();

  // The same app without the field that holds the link, then without the linked stream.
  const info = structuredClone(fx.introspection.get(CLIENT_TOKEN)) as {
    authorization_details: { streams: { fields: string[]; name: string; required_fields: string[] }[] }[];
  };
  const [detail] = info.authorization_details;
  assert.ok(detail);
  for (const stream of detail.streams) {
    if (stream.name !== "children") continue;
    stream.fields = ["id", "name"];
    stream.required_fields = ["id"];
  }
  fx.introspection.set(CLIENT_TOKEN, info);
  await refuses();
  detail.streams = detail.streams.filter((stream) => stream.name !== "children");
  await refuses();
});
