// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as navigation from "next/navigation";

mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", { namedExports: { ...navigation, useRouter: () => ({ refresh() {}, replace() {} }) } });

test("the status poller releases an error response body", async () => {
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

test("the status poller answers an error without waiting for a body that never finishes", async () => {
  const { fetchNekoStatus } = await import("./stream-viewer.tsx");
  const response = new Response(new ReadableStream({ start() {} }), { status: 500 });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => response) as typeof fetch;
  try {
    const answer = await Promise.race([
      fetchNekoStatus("/status"),
      new Promise((resolve) => setTimeout(() => resolve("waited on the body"), 1000)),
    ]);
    assert.notEqual(answer, "waited on the body");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
