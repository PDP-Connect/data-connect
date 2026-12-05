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
    seen.push(input instanceof Request ? input.url : String(input));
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

// The self link of the legacy answer names the same record the caller asked for, so the query the caller sent
// (the connector and the expansions) stays on it; only the selector goes back to the stored id.
test("the legacy self link keeps the request's other query and swaps only the selector", async () => {
  const { fetch: hosted } = hostedFetch(() =>
    Response.json({ connector_key: "source-a", id: "rec-1", instance_id: "public-a", links: { self: "x" }, object: "record" })
  );
  const response = await hosted(
    "http://rs.test/v1/streams/items/records/rec-1?connector_id=source-a&expand%5B%5D=comments&expand%5B%5D=author&connection_id=cin_a",
    INIT
  );
  const body = (await response.json()) as { links: { self: string } };
  const self = new URL(body.links.self, "http://rs.test");
  assert.equal(self.pathname, "/v1/streams/items/records/rec-1");
  assert.deepEqual(self.searchParams.getAll("connector_id"), ["source-a"]);
  assert.deepEqual(self.searchParams.getAll("expand[]"), ["comments", "author"]);
  assert.deepEqual(self.searchParams.getAll("connection_id"), ["cin_a"]);
  assert.equal(self.searchParams.has("instance_id"), false);
});

// Only the query the record contract defines is echoed on the self link; anything else a caller put on the request
// (tracking keys, another subject's id) is not reflected into the answer.
test("the legacy self link echoes only the contract's query keys", async () => {
  const { fetch: hosted } = hostedFetch(() =>
    Response.json({ connector_key: "source-a", id: "rec-1", instance_id: "public-a", links: { self: "x" }, object: "record" })
  );
  const response = await hosted(
    "http://rs.test/v1/streams/items/records/rec-1?connector_id=source-a&fields%5B%5D=title&expand%5B%5D=comments&expand_limit=3&utm_source=ad&subject_id=owner-b&connection_id=cin_a",
    INIT
  );
  const body = (await response.json()) as { links: { self: string } };
  const self = new URL(body.links.self, "http://rs.test");
  assert.deepEqual([...new Set(self.searchParams.keys())].sort(), ["connection_id", "connector_id", "expand[]", "expand_limit", "fields[]"]);
  assert.deepEqual(self.searchParams.getAll("connection_id"), ["cin_a"]);
});

// A record-shaped answer need not carry a usable `links` object. The answer still gets its legacy shape, with the
// self link the caller can replay, and nothing throws.
for (const [label, links] of [
  ["null", null],
  ["a string", "x"],
  ["an array", ["x"]],
  ["a number", 7],
] as const) {
  test(`a record whose links are ${label} still gets its legacy shape and a self link`, async () => {
    const { fetch: hosted } = hostedFetch(() =>
      Response.json({ connector_key: "source-a", id: "rec-1", instance_id: "public-a", links, object: "record" })
    );
    const response = await hosted(REQUEST, INIT);
    const body = (await response.json()) as { connection_id: string; links: Record<string, string> };
    assert.equal(body.connection_id, "cin_a");
    assert.deepEqual(Object.keys(body.links), ["self"]);
    assert.match(body.links.self ?? "", /connection_id=cin_a/u);
  });
}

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

// A legacy call need not spell the method or the scheme the way the first test does: fetch's default method is GET,
// method names are case-insensitive, and so is the `Bearer` scheme.
for (const [label, init] of [
  ["no method (the default GET)", { headers: { authorization: "Bearer opaque" } }],
  ["a lowercase method", { headers: { authorization: "Bearer opaque" }, method: "get" }],
  ["a lowercase scheme", { headers: { authorization: "bearer opaque" }, method: "GET" }],
  ["no method and a shouting scheme", { headers: { authorization: "BEARER opaque" } }],
  ["a headers list", { headers: [["Authorization", "bearer opaque"]] as [string, string][] }],
] as const) {
  test(`a stored selector is translated for a call with ${label}`, async () => {
    const { fetch: hosted, seen } = hostedFetch(() =>
      Response.json({ connector_key: "source-a", id: "rec-1", instance_id: "public-a", links: { self: "x" }, object: "record" })
    );
    const response = await hosted(REQUEST, init);
    assert.match(seen[0] ?? "", /instance_id=public-a/, "the stored id is turned into the handle");
    assert.doesNotMatch(seen[0] ?? "", /connection_id/, "the stored id is not sent on");
    assert.equal(((await response.json()) as Record<string, unknown>).connection_id, "cin_a");
  });
}

test("a stored selector is translated for a Request input, whose method and headers are its own", async () => {
  const { fetch: hosted, seen } = hostedFetch(() =>
    Response.json({ connector_key: "source-a", id: "rec-1", instance_id: "public-a", links: { self: "x" }, object: "record" })
  );
  const response = await hosted(new Request(REQUEST, { headers: { authorization: "bearer opaque" } }));
  assert.match(seen[0] ?? "", /instance_id=public-a/);
  assert.doesNotMatch(seen[0] ?? "", /connection_id/);
  assert.equal(((await response.json()) as Record<string, unknown>).connection_id, "cin_a");
});

test("a request that is not a read, or has no bearer token, is passed through untouched", async () => {
  for (const init of [
    { headers: { authorization: "Bearer opaque" }, method: "post" },
    { headers: { authorization: "Basic opaque" } },
    { headers: { authorization: "Bearerx opaque" } },
    {},
  ]) {
    const { fetch: hosted, seen } = hostedFetch(() => Response.json({ ok: true }));
    await hosted(REQUEST, init);
    assert.equal(seen[0], REQUEST, `passed through as sent: ${JSON.stringify(init)}`);
  }
});

test("a rewritten answer drops the validators of the upstream bytes and keeps cache and security headers", async () => {
  const { fetch: hosted } = hostedFetch(
    () =>
      new Response(
        JSON.stringify({ connector_key: "source-a", id: "rec-1", instance_id: "public-a", links: { self: "x" }, object: "record" }),
        {
          headers: {
            "cache-control": "private, max-age=0",
            "content-digest": "sha-256=:abc=:",
            "content-md5": "abc",
            "content-type": "application/json",
            digest: "sha-256=abc",
            etag: '"upstream"',
            "repr-digest": "sha-256=:abc=:",
            "x-content-type-options": "nosniff",
          },
        }
      )
  );
  const response = await hosted(REQUEST, INIT);
  assert.equal(((await response.json()) as Record<string, unknown>).connection_id, "cin_a");
  for (const name of ["etag", "digest", "content-digest", "repr-digest", "content-md5"]) {
    assert.equal(response.headers.get(name), null, name);
  }
  assert.equal(response.headers.get("cache-control"), "private, max-age=0");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
});
