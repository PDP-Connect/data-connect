// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Core "Effective projection" and the `field_not_granted` row: a client `fields` request that names anything outside
 * the grant is refused whole with 403 `field_not_granted`, `param: fields`, a message that names exactly the
 * requested names the grant lacks, and no records. The answer is the same whether a refused name exists in the
 * stream's schema or was invented, and the detail read refuses too.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { getDb } from "../server/db.ts";
import { fetchJson, type JsonObject, startReadFixture } from "./helpers/read-route-fixture.ts";

const RECORDS = [{ id: "repo-1", name: "one", full_name: "o/one", description: "first", language: "ts" }];
// `description` and `language` exist in the schema but are not granted.
const GRANTED = ["id", "name", "full_name"];

function withoutRequestId(body: JsonObject): JsonObject {
  const error = { ...((body.error ?? {}) as JsonObject) };
  error.request_id = undefined;
  return { ...body, error };
}

async function refusal(fx: Awaited<ReturnType<typeof startReadFixture>>, path: string) {
  const reply = await fetchJson(path, fx.client);
  assert.equal(reply.status, 403, `${path}: ${JSON.stringify(reply.body)}`);
  return reply;
}

test("ungranted and mixed field requests are refused with field_not_granted naming exactly the ungranted names", async () => {
  const fx = await startReadFixture({ grantedFields: GRANTED, records: RECORDS });
  try {
    const only = await refusal(fx, `${fx.base}?fields=description`);
    const error = only.body.error as JsonObject;
    assert.equal(error.code, "field_not_granted");
    assert.equal(error.param, "fields");
    assert.match(String(error.message), /description/);
    assert.equal(only.body.data, undefined, "no records");

    const mixed = await refusal(fx, `${fx.base}?fields=name,description,language`);
    const message = String((mixed.body.error as JsonObject).message);
    assert.match(message, /description/);
    assert.match(message, /language/);
    assert.equal(/\bname\b/.test(message), false, `the granted name is not named: ${message}`);
    assert.equal(/\bid\b|full_name/.test(message), false, message);
  } finally {
    await fx.close();
  }
});

test("a refused name that the schema has and one that is invented get the same answer", async () => {
  const fx = await startReadFixture({ grantedFields: GRANTED, records: RECORDS });
  try {
    const known = await refusal(fx, `${fx.base}?fields=name,description`);
    const invented = await refusal(fx, `${fx.base}?fields=name,nope_description`);
    // Same status, same headers that matter, same body once the two names are set aside.
    const strip = (reply: { body: JsonObject }, name: string) =>
      JSON.parse(JSON.stringify(withoutRequestId(reply.body)).replaceAll(name, "<name>"));
    assert.deepEqual(strip(known, "description"), strip(invented, "nope_description"));
    const mixedInvented = await refusal(fx, `${fx.base}?fields=title,nope`);
    assert.equal((mixedInvented.body.error as JsonObject).code, "field_not_granted");
    assert.equal((mixedInvented.body.error as JsonObject).param, "fields");
  } finally {
    await fx.close();
  }
});

test("a detail read and a change feed refuse an ungranted field instead of answering with empty data", async () => {
  const fx = await startReadFixture({ grantedFields: GRANTED, records: RECORDS });
  try {
    const detail = await refusal(fx, `${fx.base}/repo-1?fields=description`);
    assert.equal((detail.body.error as JsonObject).code, "field_not_granted");
    assert.equal((detail.body.error as JsonObject).param, "fields");
    const changes = await refusal(fx, `${fx.base}?changes_since=beginning&fields=description`);
    assert.equal((changes.body.error as JsonObject).code, "field_not_granted");
    // A fully granted request is unaffected.
    const ok = await fetchJson(`${fx.base}/repo-1?fields=name`, fx.client);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  } finally {
    await fx.close();
  }
});

test("an ungranted field is refused before the source declaration is looked up", async () => {
  const fx = await startReadFixture({ grantedFields: GRANTED, records: RECORDS });
  try {
    // With the stored declaration unreadable, only a refusal that does not need it can still be exact.
    getDb().prepare("UPDATE connectors SET manifest = '{'").run();
    const granted = await fetchJson(`${fx.base}?fields=name`, fx.client);
    assert.notEqual(granted.status, 200, "the fixture broke the declaration lookup");
    for (const path of [`${fx.base}?fields=description`, `${fx.base}/repo-1?fields=description`]) {
      const reply = await refusal(fx, path);
      assert.equal((reply.body.error as JsonObject).code, "field_not_granted", path);
    }
  } finally {
    await fx.close();
  }
});
