// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { applyApprovedDeletions } from "../server/requested-deletions.ts";
import {
  closeServer,
  createTestConnector,
  runTestConnector,
  setupConnector,
  startTestServer,
} from "./collection-profile.fixture.ts";
import { systemScope } from "../server/person-scope.ts";

const TEST_SCOPE = systemScope("test");

type Json = Record<string, unknown>;
const AT = "2026-01-01T00:00:00Z";
const stream = (name: string, extra: Json = {}): Json => ({
  name,
  primary_key: ["id"],
  semantics: "mutable_state",
  schema: { type: "object", required: ["id"], properties: { id: { type: "string" }, v: { type: "string" } } },
  ...extra,
});
const record = (name: string, id: string, extra: Json = {}): Json => ({
  type: "RECORD",
  stream: name,
  key: id,
  data: { id },
  emitted_at: AT,
  ...extra,
});
const done = (records_emitted: number): Json => ({ type: "DONE", status: "succeeded", records_emitted });

/** One real server and one registered source; `sync` runs a real connector process that sends `messages`. */
async function withSource(
  streams: Json[],
  body: (source: {
    sync: (messages: Json[], opts?: Json) => Promise<{ records_permanently_rejected?: number; status?: string }>;
    served: (name: string) => Promise<Json[]>;
  }) => Promise<void>
) {
  const server = await startTestServer({ asPort: 0, rsPort: 0, dbPath: ":memory:", quiet: true });
  try {
    const manifest = { connector_id: "judged", display_name: "Judged", protocol_version: "0.1.0", version: "1.0.0", streams };
    const { ownerToken, connectorId } = await setupConnector(server, server.asPort, manifest as never);
    const rsUrl = `http://localhost:${server.rsPort}`;
    await body({
      async sync(messages, opts = {}) {
        const connector = createTestConnector(messages);
        try {
          return await runTestConnector({
            connectorId,
            connectorPath: connector.connectorPath,
            manifest,
            ownerToken,
            persistState: true,
            rsUrl,
            ...opts,
          } as never);
        } finally {
          connector.cleanup();
        }
      },
      async served(name) {
        const res = await fetch(`${rsUrl}/v1/streams/${name}/records?connector_id=${connectorId}`, {
          headers: { Authorization: `Bearer ${ownerToken}` },
        });
        assert.equal(res.status, 200);
        return ((await res.json()) as { data: Json[] }).data;
      },
    });
  } finally {
    await closeServer(server);
  }
}

// Collection Profile 0.2.0, 5.2: "A connector MUST NOT delete from an `append_only` stream." Section 6, item 8: the
// runtime "terminates a connector on a protocol violation".
test("a connector cannot delete a record of an append_only stream", () =>
  withSource([stream("messages", { semantics: "append_only" })], async ({ sync, served }) => {
    assert.equal((await sync([record("messages", "m1"), done(1)])).status, "succeeded");
    await assert.rejects(sync([record("messages", "m1", { op: "delete" }), done(1)]), /only ever adds records/);
    assert.deepEqual((await served("messages")).map((r) => r.id), ["m1"], "the message must remain");
  }));

// Collection Profile 0.2.0, 5.1: "A simple canonical record key is its string value"; 5.2 lets `key` be a string or an
// array of strings. Both spellings name one record.
test("a delete keyed [\"r1\"] removes the record stored under \"r1\"", () =>
  withSource([stream("items")], async ({ sync, served }) => {
    assert.equal((await sync([record("items", "r1"), done(1)])).status, "succeeded");
    assert.equal((await sync([record("items", "r1", { key: ["r1"], op: "delete" }), done(1)])).status, "succeeded");
    await applyApprovedDeletions(TEST_SCOPE);
    assert.deepEqual((await served("items")).map((r) => r.id), [], "the deleted record is still served");
  }));

// Core, compound key encoding: a key is "used exactly as stored, with no Unicode or case normalization". Half an emoji
// can not be stored as sent, so such a key is refused, and the records around it are kept.
test("two ids cut inside different emoji are refused and never overwrite each other", () =>
  withSource([stream("items")], async ({ sync, served }) => {
    const run = await sync([
      record("items", "\ud800"),
      record("items", "\ud801", { key: ["\ud801"] }),
      record("items", "whole \u{1F600}"),
      done(3),
    ]);
    assert.equal(run.records_permanently_rejected, 2);
    assert.deepEqual((await served("items")).map((r) => r.id), ["whole \u{1F600}"]);
  }));

// Collection Profile 0.2.0, 5.1: `since` is inclusive, `until` is exclusive, and bounds compare "as exact instants".
test("a run's time range is exact below a millisecond", () => {
  const items = stream("items", {
    consent_time_field: "t",
    schema: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string" }, t: { type: "string", format: "date-time" } },
    },
  });
  const at = (id: string, t: string) => record("items", id, { data: { id, t } });
  return withSource([items], async ({ sync, served }) => {
    await sync(
      [
        at("on-the-start", "2026-01-10T00:00:00.0005Z"),
        at("before-the-end", "2026-01-20T00:00:00.000Z"),
        at("before-the-end-by-little", "2026-01-20T00:00:00.00049Z"),
        done(3),
      ],
      {
        persistState: false,
        scope: {
          streams: [
            { name: "items", time_range: { since: "2026-01-10T00:00:00.0005Z", until: "2026-01-20T00:00:00.0005Z" } },
          ],
        },
      }
    );
    assert.deepEqual((await served("items")).map((r) => r.id).sort(), [
      "before-the-end",
      "before-the-end-by-little",
      "on-the-start",
    ]);
  });
});

test("a NUL in a key cannot overwrite a real replacement character", () =>
  withSource([stream("items")], async ({ sync, served }) => {
    const run = await sync([
      record("items", "r\uFFFD"),
      record("items", "r\u0000"),
      record("items", "a\u0000", { key: ["a\u0000"] }),
      done(3),
    ]);
    assert.equal(run.records_permanently_rejected, 2);
    assert.deepEqual((await served("items")).map((r) => r.id), ["r\uFFFD"]);
  }));
