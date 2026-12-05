// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire, Module } from "node:module";
import test from "node:test";
import { dashboardRoutes } from "@pdpp/operator-ui/components/views/routes";

// Bare Node does not supply the RSC bundler's empty server-only marker.
const require = createRequire(import.meta.url);
const markerPath = require.resolve("server-only");
const marker = new Module(markerPath);
marker.loaded = true;
require.cache[markerPath] = marker;
Object.assign(globalThis, { AsyncLocalStorage });

// A Gmail thread's key is a 19-digit number: longer than a JavaScript number keeps exactly.
const KEY = "1883711026492001559";

test("the address Explore builds for a record keeps a long numeric key exactly", () => {
  const href = dashboardRoutes.record("cin_second_mail", "threads", KEY);
  assert.equal(href, `/data-sources/cin_second_mail/threads/${KEY}`);
  assert.equal(decodeURIComponent(href.split("/").at(-1) ?? ""), KEY);
});

test("opening that record asks for the exact key under the connection in the address, not another account of the same service", async (t) => {
  const requests: URL[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    requests.push(url);
    switch (url.pathname) {
      case "/owner/session":
        return new Response(null, { status: 204 });
      case "/oauth/owner_bearer":
        return Response.json({ access_token: "test-token" });
      case "/v1/owner/connections":
        return Response.json({
          data: [
            { connection_id: "cin_first_mail", instance_id: "handle_first" },
            { connection_id: "cin_second_mail", instance_id: "handle_second" },
          ],
        });
      case `/v1/streams/threads/records/${KEY}`:
        return Response.json({ id: KEY, data: { id: KEY }, emitted_at: "2026-12-04T10:00:00Z" });
      default:
        assert.fail(`Unexpected request: ${url.pathname}`);
    }
  });
  const { getRecord } = await import("./rs-client.ts");
  const record = await getRecord("gmail", "threads", KEY, { connectionId: "cin_second_mail" });
  assert.equal(record.id, KEY);
  // Every read of the record is under the second connection, and there is exactly one: a fallback read under the
  // other account would be a second read, and would be caught here rather than hidden behind the first.
  const reads = requests.filter((url) => url.pathname === `/v1/streams/threads/records/${KEY}`);
  assert.equal(reads.length, 1, "the record was read once, by its exact key");
  for (const read of reads) {
    assert.equal(read.searchParams.get("instance_id"), "handle_second");
    assert.equal(read.searchParams.get("connector_id"), "gmail");
  }
});
