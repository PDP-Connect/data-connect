// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { mountRefWebPushCreateSubscription } from "../server/routes/web-push.ts";
import { createSqliteWebPushSubscriptionStore } from "../server/web-push-notifications.ts";

test("registration saves the browser origin without changing other devices", async () => {
  initDb();
  try {
    const store = createSqliteWebPushSubscriptionStore();
    type Handler = (req: unknown, res: unknown) => Promise<void>;
    let handler: Handler | undefined;
    const app = { post(_path: string, _session: unknown, run: Handler) { handler = run; } };
    mountRefWebPushCreateSubscription(app as never, {
      getOwnerSubjectId: () => "owner-address-test",
      pdppError: (_res: unknown, status: number, code: string) => assert.fail(`unexpected ${status}: ${code}`),
      requireOwnerSession: () => undefined,
      webPushConfig: { enabled: true },
      webPushStore: store,
    } as never);
    assert.ok(handler);
    const submit = async (id: string, origin?: string) => {
      const response = { json: () => undefined, status(code: number) { assert.equal(code, 201); return this; } };
      await handler?.({
        body: { subscription: { endpoint: `https://push.example.test/${id}`, keys: { auth: "fixture-auth", p256dh: "fixture-key" } } },
        get: (name: string) => name.toLowerCase() === "origin" ? origin : undefined,
      }, response);
    };
    await submit("legacy");
    await submit("previous", "https://old.console.example.test");
    await submit("current", "https://console.example.test:8443");
    await submit("current");
    await submit("invalid", "https://console.example.test/?unrelated-query");
    const rows = await store.list("owner-address-test");
    assert.equal(rows.length, 4);
    const origins = new Map(rows.map(row => [row?.endpoint?.split("/").at(-1), row?.web_origin]));
    assert.equal(origins.get("previous"), "https://old.console.example.test");
    assert.equal(origins.get("current"), "https://console.example.test:8443");
    assert.equal(origins.get("legacy"), null);
    assert.equal(origins.get("invalid"), null);
  } finally {
    closeDb();
  }
});
