// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { loadSyncState } from "../runtime/index.ts";
import {
  closeServer,
  createTestConnector,
  runTestConnector,
  setupConnector,
  startTestServer,
} from "./collection-profile.fixture.ts";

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
    sync: (messages: Json[], opts?: Json) => Promise<{ status?: string }>;
    served: (name: string) => Promise<Json[]>;
    saved: () => Promise<Json>;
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
      saved: async () => ((await loadSyncState(connectorId, ownerToken, { rsUrl })) ?? {}) as Json,
    });
  } finally {
    await closeServer(server);
  }
}

// Collection Profile 0.2.0, 3.6: a stream "inherits the checkpoint outcome of that parent", and a valid dependency
// graph "ends at one or more self-mapped streams". Data missed two steps down must hold the root's saved position.
const window = { coverage_strategy: "checkpoint_window", freshness_strategy: "manual_as_of" };
const detail = (parent: string) => ({ coverage_strategy: "parent_detail_accounting", parent_streams: [parent] });
const coverage = (parent: string, child: string, required_keys: string[], hydrated_keys: string[]): Json => ({
  type: "DETAIL_COVERAGE",
  reference_only: true,
  state_stream: parent,
  stream: child,
  required_keys,
  hydrated_keys,
});

test("a failed stream two state_stream steps down holds the root's saved position", () =>
  withSource(
    [stream("a", window), stream("b", { ...window, state_stream: "a" }), stream("c", { ...window, state_stream: "b" })],
    async ({ sync, saved }) => {
      await sync([
        record("a", "a1"),
        { type: "SKIP_RESULT", stream: "c", reason: "stream_collection_failed", message: "c was not collected" },
        { type: "STATE", stream: "a", cursor: { after: "a1" } },
        {
          type: "DONE",
          status: "failed",
          records_emitted: 1,
          error: { code: "stream_collection_failed", message: "c failed", retryable: true },
        },
      ]).catch(() => null);
      assert.equal((await saved()).a, undefined, "a's position moved past rows of c that were never collected");
    }
  ));

test("a detail missing two parent_streams steps down holds the root's saved position", () =>
  withSource(
    [stream("orders"), stream("items", detail("orders")), stream("attachments", detail("items"))],
    async ({ sync, saved }) => {
      await sync([
        record("orders", "o1"),
        record("items", "i1"),
        coverage("orders", "items", ["i1"], ["i1"]),
        coverage("items", "attachments", ["a1"], []),
        { type: "STATE", stream: "orders", cursor: { after: "o1" } },
        done(2),
      ]).catch(() => null);
      assert.equal((await saved()).orders, undefined, "orders' position moved past an attachment that was not collected");
    }
  ));
