// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A token name the server will not take is refused with the server's own reason, as renaming is.
import assert from "node:assert/strict";
import { mock, test } from "node:test";

mock.module("server-only", { namedExports: {} });
mock.module(new URL("./owner-token.ts", import.meta.url).href, {
  namedExports: {
    getAsInternalUrl: () => "http://as.invalid",
    getOwnerSessionCookieHeader: async () => "session=synthetic",
    getReferencePublicOrigin: async () => "http://as.invalid",
    readDashboardOwnerSession: async () => null,
    referenceFetch: async () => new Response(JSON.stringify({ error: "invalid_client_metadata", error_description: "That name is used by DataConnect itself. Choose another." }), { headers: { "content-type": "application/json" }, status: 400 }),
    ReferenceServerUnreachableError: class extends Error {},
    withOwnerSessionCookie: async (init: RequestInit) => init,
  },
});

test("a refused token name is said with the server's reason", async () => {
  const { startOwnerBootstrapFlow } = await import("./operator-bootstrap.ts");
  await assert.rejects(startOwnerBootstrapFlow(undefined, "DataConnect syncs"), /That name is used by DataConnect itself\. Choose another\./);
});
