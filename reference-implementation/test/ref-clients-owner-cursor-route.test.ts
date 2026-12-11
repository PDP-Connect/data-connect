// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { mountRefClients } from "../server/routes/ref-admin.ts";

test("owner client route returns the full inventory and does not honour cursors", async () => {
  let handler: (req: unknown, res: unknown) => Promise<void> = async () => { throw Error("route not mounted"); };
  const clients = [{ client_id: "inactive", active_token_count: 0 }, { client_id: "active", active_token_count: 1 }];
  let calls = 0;
  const app = { get: (_path: string, ...handlers: unknown[]) => { handler = handlers.at(-1) as typeof handler; } };
  const context = { requireOwnerSession: () => {}, getOwnerSubjectId: () => "owner", listOwnerIssuedClients: async (subject: string) => { assert.equal(subject, "owner"); calls++; return clients; }, handleError: (_res: unknown, error: unknown) => { throw error; } };
  mountRefClients(app as unknown as Parameters<typeof mountRefClients>[0], context as unknown as Parameters<typeof mountRefClients>[1]);
  const responses: unknown[] = [];
  for (const query of [{ owner: "true" }, { owner: "true", cursor: "next", limit: "1" }]) {
    await handler({ query }, { json: (body: unknown) => responses.push(body) });
  }
  assert.equal(calls, 2);
  assert.deepEqual(responses, [{ object: "list", data: clients, has_more: false }, { object: "list", data: clients, has_more: false }]);
});
