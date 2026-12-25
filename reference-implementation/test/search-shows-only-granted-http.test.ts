// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What an app reads from a search depends only on what its grant shows. Core: "changes outside the client's authorized
 * view must not be inferable", and "A client-token response MUST NOT include `emitted_at`".
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  CLIENT_TOKEN,
  CONNECTOR_ID,
  INTERNAL_A,
  INTERNAL_B,
  INTERNAL_FOREIGN,
  ingestRecord,
  makeFixture,
} from "./helpers/pairwise-rs-read-fixture.ts";
import { drainConnectorInstanceIndexWork } from "../server/records.ts";

interface Hit {
  authored_at?: string;
  emitted_at?: string;
  record_key: string;
}

const SEARCHES = ["", "/semantic", "/hybrid"].map((kind) => `/v1/search${kind}?q=unique%20application&streams[]=top_artists`);

const save = async (instance: string, key: string, data: Record<string, unknown>, emitted_at: string) => {
  await ingestRecord(
    { connector_id: CONNECTOR_ID, connector_instance_id: instance },
    { data: { id: key, ...data }, emitted_at, key, stream: "top_artists" }
  );
};

test("an app's search answer does not change with data outside its grant", async (t) => {
  const fx = await makeFixture(t, { searchableHiddenFields: true, semanticCrossStreamDisabled: true });
  const visible = { observed_at: "2026-03-01T00:00:00Z", rank: 7 };
  // Two records with the same words, saved in the order opposite to their keys.
  for (const key of ["tie-2", "tie-1"]) {
    await save(INTERNAL_A, key, { ...visible, name: "unique application tie" }, "2026-03-01T00:00:00Z");
  }
  await save(INTERNAL_A, "long", { ...visible, name: "unique unique application among many other words" }, "2026-03-01T00:00:00Z");
  await drainConnectorInstanceIndexWork();
  const read = async () => {
    const replies = [];
    for (const path of SEARCHES) {
      const reply = await fx.client(path);
      assert.equal(reply.status, 200, reply.text);
      replies.push({ data: reply.body.data as Hit[], meta: reply.body.meta });
    }
    return replies;
  };
  const before = await read();
  for (const { data } of before) {
    assert.ok(data.length >= 4, "every record with the words is found");
  }
  // SQLite gives the records of one name in the order of their keys, as PostgreSQL does.
  assert.deepEqual(before[0]?.data.map((hit) => hit.record_key).filter((key) => key.startsWith("tie")), ["tie-1", "tie-2"]);

  // Only fields that the grant does not list, and other people's records, change from here on.
  const hidden = { image_url: "unique unique application", updated_at: "2026-07-07T07:07:07Z" };
  await save(INTERNAL_A, "tie-1", { ...visible, ...hidden, name: "unique application tie" }, "2026-07-07T07:07:07Z");
  await save(INTERNAL_B, "shared", { ...visible, ...hidden, name: "application B" }, "2026-07-07T07:07:07Z");
  for (let index = 0; index < 30; index += 1) {
    await save(INTERNAL_FOREIGN, `other-${index}`, { ...visible, name: "unique application of another person" }, "2026-07-07T07:07:07Z");
  }
  await drainConnectorInstanceIndexWork();
  assert.deepEqual(await read(), before);

  for (const [index, path] of SEARCHES.entries()) {
    for (const hit of before[index]?.data ?? []) {
      assert.equal("emitted_at" in hit, false, `${path} tells no app when a record was emitted`);
      assert.equal("authored_at" in hit, false, `${path} gives no date from a field that is not granted`);
    }
    const owner = (await fx.owner(path)).body.data as Hit[];
    assert.equal(owner.find((hit) => hit.record_key === "tie-1")?.emitted_at, "2026-07-07T07:07:07Z", `${path} for the owner`);
  }

  // The date of a granted field stays.
  const info = structuredClone(fx.introspection.get(CLIENT_TOKEN)) as { authorization_details: { streams: { fields: string[]; name: string }[] }[] };
  for (const stream of info.authorization_details[0]?.streams ?? []) {
    if (stream.name === "top_artists") stream.fields.push("updated_at");
  }
  fx.introspection.set(CLIENT_TOKEN, info);
  for (const path of SEARCHES.slice(0, 2)) {
    const hits = (await fx.client(path)).body.data as Hit[];
    assert.equal(hits.find((hit) => hit.record_key === "tie-1")?.authored_at, "2026-07-07T07:07:07Z", path);
  }
});
