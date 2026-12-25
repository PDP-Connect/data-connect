// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An app's list keeps the order of its grant. Core "Stable sort": "Client-token list reads use the grant's frozen
 * `sort_field` when present", whatever field the source declares for its order later.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { issueRsCursor } from "../server/rs-opaque-cursors.ts";
import {
  CLIENT_A,
  CLIENT_B,
  CLIENT_ID,
  CLIENT_TOKEN,
  CONNECTOR_ID,
  GRANT_ID,
  INTERNAL_A,
  INTERNAL_B,
  ingestRecord,
  makeFixture,
  OWNER_SUBJECT,
  type Reply,
  SOURCE_ID,
} from "./helpers/pairwise-rs-read-fixture.ts";

const LIST = "/v1/streams/events/records";
const DATE = { format: "date-time", type: "string" };
// `when` and `secret` give two different orders. `e2` names its instant with an offset; `e5` has no date.
const EVENTS = [
  ["e1", "2026-03-01T00:00:00Z", 3],
  ["e2", "2026-03-02T09:00:00+09:00", 1],
  ["e3", "2026-03-03T00:00:00Z", 4],
  ["e4", "2026-03-04T00:00:00Z", 2],
  ["e5", undefined, 5],
] as const;
const NEWEST_FIRST = ["e4", "e3", "e2", "e1", "e5"];
const OLDEST_FIRST = ["e1", "e2", "e3", "e4", "e5"];

const keys = (reply: Reply): string[] => {
  assert.equal(reply.status, 200, reply.text);
  return (reply.body.data as { id: string }[]).map((record) => record.id);
};
const code = (reply: Reply) => (reply.body.error as { code: string } | undefined)?.code;

test("an app's list keeps the order of its grant when the source declares another one", async (t) => {
  const fx = await makeFixture(t);
  const declareOrder = (cursorField: string | undefined, properties: Record<string, unknown> = {}) =>
    fx.redeclare((streams) => {
      const others = streams.filter((stream) => stream.name !== "events");
      streams.splice(0, streams.length, ...others, {
        name: "events",
        primary_key: ["id"],
        ...(cursorField ? { cursor_field: cursorField } : {}),
        schema: {
          properties: { id: { type: "string" }, secret: DATE, when: DATE, ...properties },
          required: ["id"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      });
    });
  await declareOrder("when");
  for (const [key, when, secret] of EVENTS) {
    await ingestRecord(
      { connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A },
      {
        data: { id: key, secret: `2026-05-0${secret}T00:00:00Z`, ...(when ? { when } : {}) },
        emitted_at: "2026-06-01T00:00:00Z",
        key,
        stream: "events",
      }
    );
  }
  const info = structuredClone(fx.introspection.get(CLIENT_TOKEN)) as Record<string, unknown>;
  const granted = (instanceIds: string[]) => ({
    fields: ["id", "when"],
    instance_ids: instanceIds,
    name: "events",
    required_fields: ["id"],
    sort_field: "when",
  });
  const grantOn = (...instanceIds: string[]) => {
    const details = structuredClone(info.authorization_details) as { streams: unknown[] }[];
    details[0]?.streams.push(granted(instanceIds));
    const handles = [[CLIENT_A, INTERNAL_A], [CLIENT_B, INTERNAL_B]].filter(([, id]) => instanceIds.includes(id as string));
    fx.introspection.set(CLIENT_TOKEN, {
      ...info,
      authorization_details: details,
      pdpp_instance_bindings: [
        ...(info.pdpp_instance_bindings as unknown[]),
        ...handles.map(([instance_id, rs_instance]) => ({ instance_id, rs_instance, source_id: SOURCE_ID, stream: "events" })),
      ],
    });
  };
  const keepsItsOrder = async (label: string) => {
    for (const instances of [[INTERNAL_A], [INTERNAL_A, INTERNAL_B]]) {
      grantOn(...instances);
      assert.deepEqual(keys(await fx.client(LIST)), NEWEST_FIRST, label);
      assert.deepEqual(keys(await fx.client(`${LIST}?order=asc`)), OLDEST_FIRST, label);
      const paged: string[] = [];
      let next = "";
      do {
        const page = await fx.client(`${LIST}?limit=2${next}`);
        paged.push(...keys(page));
        next = page.body.next_cursor ? `&cursor=${encodeURIComponent(page.body.next_cursor as string)}` : "";
      } while (next && paged.length < 10);
      assert.deepEqual(paged, NEWEST_FIRST, `${label}, page by page`);
    }
    grantOn(INTERNAL_A);
  };

  await keepsItsOrder("as granted");
  const first = await fx.client(`${LIST}?limit=2`);
  const held = `${LIST}?limit=3&cursor=${encodeURIComponent(first.body.next_cursor as string)}`;
  const since = (await fx.client(`${LIST}?changes_since=beginning`)).body.next_changes_since as string;

  await declareOrder("secret");
  await keepsItsOrder("another field");
  assert.deepEqual(keys(await fx.client(held)), NEWEST_FIRST.slice(2), "a cursor goes on where it was");
  assert.deepEqual(
    keys(await fx.owner(`${LIST}?connector_id=${CONNECTOR_ID}`)),
    ["e5", "e3", "e1", "e4", "e2"],
    "the owner reads in the order the source declares now"
  );
  await declareOrder(undefined);
  await keepsItsOrder("no field");
  await declareOrder("secret", { when: { type: "string" } });
  await keepsItsOrder("the field no longer a date");
  await declareOrder("when");
  await keepsItsOrder("the first field again");
  assert.equal((await fx.client(`${LIST}?changes_since=${encodeURIComponent(since)}`)).status, 200);

  // A page cursor from before lists followed the grant holds a place in another order, so it is refused.
  const authority = { client_id: CLIENT_ID, grant_id: GRANT_ID, subject_id: OWNER_SUBJECT, token_kind: "client" };
  const cursorOf = (context: Record<string, unknown>) =>
    issueRsCursor({
      context: {
        authority,
        bindings: [INTERNAL_A],
        filters: null,
        granted: granted([INTERNAL_A]),
        ownerOrder: null,
        query: { order: "desc" },
        source: SOURCE_ID,
        stream: "events",
        version: "0.1",
        view: null,
        ...context,
      },
      internalCursor: JSON.stringify({ cursor: "none", since: null }),
      kind: "page",
      scope: { authority, stream: "events" },
    });
  const answer = async (context: Record<string, unknown>) =>
    fx.client(`${LIST}?cursor=${encodeURIComponent(await cursorOf(context))}`);
  const older = await answer({});
  assert.equal(older.status, 400, older.text);
  assert.equal(code(older), "invalid_cursor");
  assert.match(older.text, /does not belong to this query context/);
  // The same cursor with the sort field in its context gets past that check, to its made-up place.
  assert.match((await answer({ grantOrder: "when" })).text, /Malformed cursor/);
});
