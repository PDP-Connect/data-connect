// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The link of a search hit opens that hit's record, also when the source has two accounts that hold the same key.
import assert from "node:assert/strict";
import test from "node:test";
import { getConnectorManifest } from "../server/auth.ts";
import { semanticIndexBackfillForManifest } from "../server/search-semantic.ts";
import {
  CONNECTOR_ID,
  INTERNAL_A,
  INTERNAL_B,
  makeFixture,
  OWNER_A,
  OWNER_B,
} from "./helpers/pairwise-rs-read-fixture.ts";

/** An opened record names its account by handle; the owner's search hit names it by stored id. */
const OWNER_HANDLES = new Map<string | undefined, string>([
  [INTERNAL_A, OWNER_A],
  [INTERNAL_B, OWNER_B],
]);

interface Hit {
  connection_id?: string;
  instance_id?: string;
  record_key: string;
  record_url: string;
}

test("every search hit's link opens that record, for the owner and for an app", async (t) => {
  const fx = await makeFixture(t, { searchableNames: true, semanticCrossStreamDisabled: true });
  const manifest = await getConnectorManifest(CONNECTOR_ID);
  for (const instance of [INTERNAL_A, INTERNAL_B]) {
    // biome-ignore lint/performance/noAwaitInLoops: the two passes write one shared index.
    await semanticIndexBackfillForManifest({
      manifest: { ...manifest, connector_instance_id: instance } as never,
      orphanStreamCleanup: false,
    });
  }

  for (const [reader, read] of [
    ["owner", fx.owner],
    ["app", fx.client],
  ] as const) {
    for (const path of ["/v1/search", "/v1/search/semantic", "/v1/search/hybrid"]) {
      const label = `${reader} ${path}`;
      // biome-ignore lint/performance/noAwaitInLoops: one server, read in order.
      const found = await read(`${path}?q=application&streams=top_artists`);
      assert.equal(found.status, 200, `${label}: ${found.text}`);
      const hits = found.body.data as unknown as Hit[];
      assert.deepEqual(hits.map((hit) => hit.record_key).sort(), ["shared", "shared", "unique-a"], label);
      const opened = await Promise.all(hits.map(async (hit) => ({ hit, reply: await read(hit.record_url) })));
      for (const { hit, reply } of opened) {
        assert.equal(reply.status, 200, `${label} ${hit.record_url}: ${reply.text}`);
        assert.equal(reply.body.id, hit.record_key);
        const account = reader === "owner" ? OWNER_HANDLES.get(hit.connection_id) : hit.instance_id;
        assert.ok(account, label);
        assert.equal(reply.body.instance_id, account, `${label} ${hit.record_url} opens the hit's own account`);
      }
    }
  }
});
