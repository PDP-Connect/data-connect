// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";

/**
 * A page of messages waited seconds for its stream's metadata on a source with a long history, because the server
 * worked out when that source last synced. No page shows that part, so the console asks for the metadata without it.
 */
test("the console asks for stream metadata without freshness, and for nothing else that way", async (t) => {
  mock.module("server-only", { exports: {} });
  mock.module("./verify-session.ts", { exports: { verifyDashboardSession: async () => undefined } });
  mock.module(new URL("./owner-token.ts", import.meta.url).href, {
    exports: {
      getAsInternalUrl: () => "http://as.example.test",
      getOwnerToken: async () => "token",
      getRsInternalUrl: () => "http://rs.example.test",
      ReferenceServerUnreachableError: class extends Error {},
      referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
      withOwnerSessionCookie: async (init: RequestInit = {}) => init,
    },
  });
  const { getStreamMetadata, listStreams } = await import("./rs-client.ts");
  const sent: { path: string; skip: string | null }[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    sent.push({ path: `${url.pathname}${url.search}`, skip: new Headers(init?.headers).get("x-dc-skip-freshness") });
    return Response.json({ data: [], name: "messages" });
  });

  await getStreamMetadata("made-up", "messages", { connectionId: "c1", signal: new AbortController().signal });
  await listStreams("made-up");

  assert.deepEqual(sent, [
    { path: "/v1/streams/messages?connection_id=c1&connector_id=made-up", skip: "1" },
    { path: "/v1/streams?connector_id=made-up", skip: null },
  ]);
});
