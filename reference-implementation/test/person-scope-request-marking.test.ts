// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Every request the server handles is marked as request handling, so no
 * request path can act as a connection's owner (server/person-scope.ts):
 * a request acts for the person who sent it.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { detachFromRequest, personScopeForConnectionOwner, systemScope } from "../server/person-scope.ts";
import { createApp as createAppUntyped } from "../server/transport.ts";

interface ProbeApp {
  get: (path: string, handler: (req: unknown, res: { json: (body: unknown) => void }) => Promise<void>) => void;
  fastify: {
    close: () => Promise<void>;
    inject: (options: { method: string; url: string }) => Promise<{ json: () => unknown; statusCode: number }>;
  };
}

const createApp = createAppUntyped as unknown as () => ProbeApp;

function outcome(make: () => unknown): "made" | "refused" {
  try {
    make();
    return "made";
  } catch {
    return "refused";
  }
}

test("a route handler cannot act as a connection's owner, even after an await", async () => {
  const app = createApp();
  app.get("/_test/owner-probe", async (_req, res) => {
    await new Promise((resolve) => setImmediate(resolve));
    const sweep = systemScope("probe");
    res.json({
      handedOff: outcome(() => detachFromRequest(() => personScopeForConnectionOwner(sweep, "person_a"))),
      inRequest: outcome(() => personScopeForConnectionOwner(sweep, "person_a")),
    });
  });
  try {
    const reply = await app.fastify.inject({ method: "GET", url: "/_test/owner-probe" });
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(reply.json(), { handedOff: "made", inRequest: "refused" });
  } finally {
    await app.fastify.close();
  }
});
