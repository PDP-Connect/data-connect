// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createHostedRecordFetch } from "../server/hosted-record-fetch.ts";

const token = {
  active: true,
  client_id: "client-a",
  grant: { source: { id: "source-a" }, streams: [{ instance_ids: ["cin_a"], name: "items" }] },
  pdpp_instance_bindings: [{ instance_id: "public-a", rs_instance: "cin_a", source_id: "source-a", stream: "items" }],
  pdpp_token_kind: "client",
  subject_id: "owner-a",
};
const REQUEST = "http://rs.test/v1/streams/items/records/rec-1?connection_id=cin_a";
const INIT = { headers: { authorization: "Bearer opaque" }, method: "GET" };

function hostedFetch(answer: () => Response) {
  const seen: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    seen.push(String(input));
    return answer();
  }) as typeof fetch;
  return { fetch: createHostedRecordFetch("http://rs.test", async () => token, fetchImpl), seen };
}

test("a stored selector is translated to the app's handle and the answer keeps its legacy shape", async () => {
  const { fetch: hosted, seen } = hostedFetch(() =>
    Response.json({ connector_key: "source-a", id: "rec-1", instance_id: "public-a", links: { self: "x" }, object: "record" })
  );
  const response = await hosted(REQUEST, INIT);
  assert.match(seen[0] ?? "", /instance_id=public-a/);
  assert.doesNotMatch(seen[0] ?? "", /connection_id/);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.connection_id, "cin_a");
});

// The legacy shape is returned only to a caller that presented the stored id; every other request is answered
// pairwise, with no stored id anywhere in the response.
test("a request that carries the app's handle is answered pairwise, with no stored id", async () => {
  const { fetch: hosted, seen } = hostedFetch(() =>
    Response.json({
      connector_key: "source-a",
      id: "rec-1",
      instance_id: "public-a",
      links: { self: "/v1/streams/items/records/rec-1?instance_id=public-a" },
      object: "record",
    })
  );
  const response = await hosted("http://rs.test/v1/streams/items/records/rec-1?instance_id=public-a", INIT);
  assert.equal(seen[0], "http://rs.test/v1/streams/items/records/rec-1?instance_id=public-a");
  const text = await response.text();
  assert.doesNotMatch(text, /cin_a/);
  assert.equal((JSON.parse(text) as Record<string, unknown>).instance_id, "public-a");
});

test("a stored selector for an instance the caller's grant lacks is not translated and gets no stored id back", async () => {
  const { fetch: hosted, seen } = hostedFetch(() => Response.json({ error: { code: "not_found" } }, { status: 404 }));
  const response = await hosted("http://rs.test/v1/streams/items/records/rec-1?connection_id=cin_other", INIT);
  assert.match(seen[0] ?? "", /connection_id=cin_other/);
  assert.equal(response.status, 404);
});

for (const [label, make] of [
  ["an empty body", () => new Response("", { status: 200 })],
  ["an HTML page from a proxy", () => new Response("<html>Bad gateway</html>", { headers: { "content-type": "text/html" }, status: 200 })],
  ["a JSON array", () => Response.json([{ id: "rec-1" }])],
  ["JSON null", () => new Response("null", { status: 200 })],
] as const) {
  test(`a successful answer that is ${label} reaches the caller unchanged`, async () => {
    const original = make();
    const expected = await original.clone().text();
    const { fetch: hosted } = hostedFetch(() => original);
    const response = await hosted(REQUEST, INIT);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), expected);
  });
}
