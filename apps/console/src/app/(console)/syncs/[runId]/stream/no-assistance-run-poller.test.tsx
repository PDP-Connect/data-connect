// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";

mock.module("next/navigation", { namedExports: { useRouter: () => ({ refresh() {} }) } });
mock.module("../../../lib/run-assistance.ts", {
  namedExports: { getCurrentBrowserSurfaceAssistance: () => null },
});

test("the run poller releases an error response body", async () => {
  const { browserSurfaceAssistanceIsReady } = await import("./no-assistance-run-poller.tsx");
  const response = new Response(JSON.stringify({ error: "unavailable" }), {
    headers: { "content-type": "application/json" },
    status: 500,
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => response) as typeof fetch;
  try {
    assert.equal(await browserSurfaceAssistanceIsReady("run-1", new AbortController().signal), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(response.bodyUsed, true);
});

test("the run poller answers an error without waiting for a body that never finishes", async () => {
  const { browserSurfaceAssistanceIsReady } = await import("./no-assistance-run-poller.tsx");
  const response = new Response(new ReadableStream({ start() {} }), { status: 500 });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => response) as typeof fetch;
  try {
    const answer = await Promise.race([
      browserSurfaceAssistanceIsReady("run-1", new AbortController().signal),
      new Promise((resolve) => setTimeout(() => resolve("waited on the body"), 1000)),
    ]);
    assert.equal(answer, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
