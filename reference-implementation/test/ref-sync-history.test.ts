// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { mountRefSyncHistory, type HistoryHandler } from "../server/routes/ref-sync-history.ts";
test("sync history uses the owner gate and rejects invalid days before reading", async () => {
  const gate = () => undefined;
  const mounted = new Map<string, unknown[]>();
  const errors: number[] = [];
  mountRefSyncHistory({ get: (path, ...args) => { mounted.set(path, args); } }, {
    requireOwnerSession: gate,
    requireReadAuthority: () => undefined,
    pdppError: (_res, status) => { errors.push(status); },
    handleError: (_res, error) => { throw error; },
  });
  assert.deepEqual([...mounted.keys()].sort(), ["/_ref/sync-history", "/_ref/sync-history/scheduled-waits"]);
  for (const handlers of mounted.values()) assert.equal(handlers[0], gate);
  const handler = mounted.get("/_ref/sync-history")!.at(-1) as HistoryHandler;
  await handler({ query: { first: "bad", last: "2026-11-25" } }, { json: () => undefined });
  const waits = mounted.get("/_ref/sync-history/scheduled-waits")!.at(-1) as HistoryHandler;
  await waits({ query: { connections: Array.from({ length: 101 }, (_, i) => `c${i}`).join(",") } }, { json: () => undefined });
  assert.deepEqual(errors, [400, 400]);
});
