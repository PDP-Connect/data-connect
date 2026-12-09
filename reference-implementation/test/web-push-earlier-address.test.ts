// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { readAuthorityMiddleware, type ReadAuthority } from "../server/read-authority.ts";
import { mountRefWebPushCreateSubscription } from "../server/routes/web-push.ts";
import { createSqliteWebPushSubscriptionStore } from "../server/web-push-notifications.ts";

test("registration saves the browser origin without changing other devices", async () => {
  initDb();
  try {
    const ownerSubjectId = "owner-address-test";
    const store = createSqliteWebPushSubscriptionStore();
    type FixtureRequest = {
      headers: Record<string, string | undefined>;
      readAuthority?: ReadAuthority;
      body: unknown;
      get: (name: string) => string | undefined;
    };
    type Handler = (req: FixtureRequest, res: unknown) => Promise<void>;
    const requireReadAuthority = readAuthorityMiddleware<FixtureRequest, unknown>(
      {
        people: {
          findBySubject: async (subjectId) => subjectId === ownerSubjectId ? {
            createdAt: 0,
            hasRecoveryCode: false,
            hasVerifier: false,
            isAdmin: true,
            lastSignedInAt: null,
            name: "Fixture owner",
            nameSource: "typed",
            personId: "fixture-person",
            pausedAt: null,
            purgedAt: null,
            removedAt: null,
            signInName: null,
            subjectId,
          } : null,
        },
        readSession: async () => ({ sub: ownerSubjectId }),
      },
      { purpose: "person_data", refuse: (_res, error) => assert.fail(`unexpected ${error.status}: ${error.code}`) },
    );
    let route: { authorize: typeof requireReadAuthority; run: Handler } | undefined;
    const app = {
      post(_path: string, _session: unknown, authorize: typeof requireReadAuthority, run: Handler) {
        route = { authorize, run };
      },
    };
    mountRefWebPushCreateSubscription(app as never, {
      handleError: (_res: unknown, error: unknown) => { throw error; },
      pdppError: (_res: unknown, status: number, code: string) => assert.fail(`unexpected ${status}: ${code}`),
      requireOwnerSession: () => undefined,
      requireReadAuthority,
      webPushConfig: { enabled: true },
      webPushStore: store,
    } as never);
    assert.ok(route);
    const { authorize, run } = route;
    const submit = async (id: string, origin?: string) => {
      const response = { json: () => undefined, status(code: number) { assert.equal(code, 201); return this; } };
      const request: FixtureRequest = {
        headers: {},
        body: { subscription: { endpoint: `https://push.example.test/${id}`, keys: { auth: "fixture-auth", p256dh: "fixture-key" } } },
        get: (name: string) => name.toLowerCase() === "origin" ? origin : undefined,
      };
      let authorized = false;
      await authorize(request, response, () => { authorized = true; });
      assert.ok(authorized);
      await run(request, response);
    };
    await submit("legacy");
    await submit("previous", "https://old.console.example.test");
    await submit("current", "https://console.example.test:8443");
    await submit("current");
    await submit("invalid", "https://console.example.test/?unrelated-query");
    const rows = await store.list(ownerSubjectId);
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
