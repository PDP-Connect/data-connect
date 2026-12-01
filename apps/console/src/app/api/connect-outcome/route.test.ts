// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";

const upstream: string[] = [];
mock.module(new URL("../../(console)/lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    refFetch: async (path: string) => {
      upstream.push(path);
      throw new Error("404 not_found");
    },
  },
});
mock.module(new URL("../../(console)/lib/control-flow.ts", import.meta.url).href, {
  namedExports: { rethrowControlFlow: () => {} },
});

async function get(request: string | null): Promise<Response> {
  const { GET } = await import("./route.ts");
  const url = request === null
    ? "https://console.test/api/connect-outcome"
    : `https://console.test/api/connect-outcome?request=${encodeURIComponent(request)}`;
  return GET(new Request(url));
}

const NOT_FOUND_BODY = { error: "Request unavailable" };

for (const [label, id] of [
  ["a path traversal segment", "../../_ref/approvals/appr_0123456789abcdef"],
  ["a slash", "appr_0123456789abcdef/outcome"],
  ["a space", "appr_0123 56789abcdef"],
  ["an uppercase id", "appr_0123456789ABCDEF"],
  ["a missing prefix", "0123456789abcdef"],
  ["an empty value", ""],
  ["an overlong value", `appr_${"a".repeat(500)}`],
  ["a missing parameter", null],
] as const) {
  test(`bad-shape id (${label}) gets not-found without a server call`, async () => {
    const before = upstream.length;
    const response = await get(id);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), NOT_FOUND_BODY);
    assert.equal(upstream.length, before);
  });
}

test("well-formed unknown id reaches the server and gets the same not-found", async () => {
  const before = upstream.length;
  const response = await get("appr_0123456789abcdef");
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), NOT_FOUND_BODY);
  assert.deepEqual(upstream.slice(before), ["/_ref/approvals/appr_0123456789abcdef/outcome"]);
});
