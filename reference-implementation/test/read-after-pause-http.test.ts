// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pausing or disconnecting a source stops new syncs and nothing else: every read of the records already saved gives
// the owner, and an app whose access still stands, the same answer as before.
import assert from "node:assert/strict";
import test from "node:test";
import { getConnectorManifest } from "../server/auth.ts";
import { semanticIndexBackfillForManifest } from "../server/search-semantic.ts";
import {
  CLIENT_B,
  CONNECTOR_ID,
  INTERNAL_A,
  INTERNAL_B,
  makeFixture,
  type Reply,
} from "./helpers/pairwise-rs-read-fixture.ts";

const RECORDS = "/v1/streams/top_artists/records";
const OWNER_B_ONLY = `connector_id=${CONNECTOR_ID}&connection_id=${INTERNAL_B}`;
const SEARCH = "q=application&streams=top_artists";

const READS = {
  app: [
    RECORDS,
    `${RECORDS}?instance_id=${CLIENT_B}`,
    `${RECORDS}/shared?instance_id=${CLIENT_B}`,
    `${RECORDS}/shared/field-window?field=name&instance_id=${CLIENT_B}`,
    `${RECORDS}?changes_since=beginning`,
    `/v1/streams/top_artists/aggregate?metric=count&instance_id=${CLIENT_B}`,
    "/v1/streams",
    `/v1/search?${SEARCH}`,
    `/v1/search/semantic?${SEARCH}`,
  ],
  owner: [
    `${RECORDS}?connector_id=${CONNECTOR_ID}`,
    `${RECORDS}?${OWNER_B_ONLY}`,
    `${RECORDS}/shared?${OWNER_B_ONLY}`,
    `${RECORDS}/shared/field-window?field=name&${OWNER_B_ONLY}`,
    `${RECORDS}?changes_since=beginning&${OWNER_B_ONLY}`,
    `/v1/streams/top_artists/aggregate?metric=count&${OWNER_B_ONLY}`,
    `/v1/streams?connector_id=${CONNECTOR_ID}`,
    `/v1/search?${SEARCH}`,
    `/v1/search/semantic?${SEARCH}`,
  ],
} as const;

/** The records and counts of an answer; ids of this one request, its cursors and its times are left out. */
function content(reply: Reply): unknown {
  const { data, groups, id, value } = reply.body;
  return JSON.parse(
    JSON.stringify({ data, groups, id, status: reply.status, value }, (key, item) =>
      key === "freshness" || key === "last_updated" ? undefined : item
    )
  );
}

for (const status of ["paused", "revoked"] as const) {
  test(`a ${status} source answers list, search, open and changes as it did before`, async (t) => {
    const fx = await makeFixture(t, { searchableNames: true, semanticCrossStreamDisabled: true });
    const manifest = await getConnectorManifest(CONNECTOR_ID);
    for (const instance of [INTERNAL_A, INTERNAL_B]) {
      // biome-ignore lint/performance/noAwaitInLoops: the two passes write one shared index.
      await semanticIndexBackfillForManifest({
        manifest: { ...manifest, connector_instance_id: instance } as never,
        orphanStreamCleanup: false,
      });
    }
    const readAll = async () =>
      Object.fromEntries(
        await Promise.all(
          (["app", "owner"] as const).flatMap((reader) =>
            READS[reader].map(async (path) => {
              const reply = await (reader === "app" ? fx.client(path) : fx.owner(path));
              return [`${reader} ${path}`, content(reply)] as const;
            })
          )
        )
      ) as Record<string, { status: number }>;

    const before = await readAll();
    for (const [read, answer] of Object.entries(before)) {
      assert.equal(answer.status, 200, `control, active: ${read}`);
    }
    const now = new Date().toISOString();
    await fx.store.updateStatus(INTERNAL_B, { revokedAt: status === "revoked" ? now : null, status, updatedAt: now });
    assert.deepEqual(await readAll(), before);

    // An owner's request to open one record has two accounts to choose from, so it must name one, also for a record
    // that only one of them holds.
    for (const record of ["shared", "unique-a", "no-such-record"]) {
      // biome-ignore lint/performance/noAwaitInLoops: one request at a time keeps a failure readable.
      const unnamed = await fx.owner(`${RECORDS}/${record}?connector_id=${CONNECTOR_ID}`);
      assert.equal(unnamed.status, 400, unnamed.text);
      assert.partialDeepStrictEqual(unnamed.body.error, { code: "invalid_request", param: "instance_id" });
    }
  });
}
