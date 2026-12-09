// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as navigation from "next/navigation";

mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", { namedExports: { ...navigation, useRouter: () => ({ refresh() {}, replace() {} }) } });

test("the status poller consumes an error response body", async () => {
  const { fetchNekoStatus } = await import("./stream-viewer.tsx");
  const response = new Response(JSON.stringify({ error: "unavailable" }), {
    headers: { "content-type": "application/json" },
    status: 500,
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => response) as typeof fetch;
  try {
    assert.deepEqual(await fetchNekoStatus("/status"), {
      page: null,
      pageCdpAvailable: null,
      pageMetricsMismatch: null,
      pageMetricsMismatchAfterReapply: null,
      playgroundEvents: null,
      screen: null,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(response.bodyUsed, true);
});
