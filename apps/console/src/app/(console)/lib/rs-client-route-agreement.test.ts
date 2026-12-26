// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mock, type TestContext, test } from "node:test";

let requestUrl = "";
let verifySession: () => Promise<void> = async () => {};
class ResourceServerHttpError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
    readonly body: string
  ) {
    super(`RS ${path} failed (${status}): ${body}`);
  }
}
class ReferenceServerUnreachableError extends Error {}
const client = (async () => {
  mock.module("server-only", { exports: {} });
  mock.module("./owner-token.ts", {
    exports: {
      referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
      ReferenceServerUnreachableError,
      ResourceServerHttpError,
      getOwnerToken: async () => "owner-token",
      getRsInternalUrl: () => "http://resource.invalid",
    },
  });
  mock.module("./verify-session.ts", { exports: { verifyDashboardSession: () => verifySession() } });
  return await import("./rs-client.ts");
})();

test("listOwnerConnectorTemplates calls the registered owner template path", async (t) => {
  const { listOwnerConnectorTemplates } = await client;
  const templates = [{ connector_id: "gmail", display_name: "Gmail" }];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    requestUrl = String(input);
    return new Response(JSON.stringify({ data: templates }), {
      headers: { "content-type": "application/json" },
      status: 200,
    });
  });
  assert.deepEqual(await listOwnerConnectorTemplates(), templates);
  assert.equal(requestUrl, "http://resource.invalid/v1/owner/connector-templates");
});

test("source: owner template route registers the client path", async () => {
  const routeSource = await readFile(
    new URL("../../../../../../reference-implementation/server/routes/owner-connector-templates.ts", import.meta.url),
    "utf8"
  );
  assert.match(routeSource, /app\.get\(\s*"\/v1\/owner\/connector-templates"/);
});

test("source: stream mint route registers the operator client path", async () => {
  const routeSource = await readFile(
    new URL("../../../../../../reference-implementation/server/streaming/routes.ts", import.meta.url),
    "utf8"
  );
  assert.match(routeSource, /app\.post\("\/_ref\/runs\/:runId\/run-interaction-stream"/);
});

test("getRecord does not send a stored id when the owner listing has no handle for it", async (t) => {
  const { getRecord } = await client;
  const recordUrls: URL[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/owner/connections") {
      return Response.json({ data: [{ connection_id: "cin_other", instance_id: "inst_other" }] });
    }
    recordUrls.push(url);
    return Response.json({ id: "rec_1", data: {} });
  });

  await assert.rejects(
    getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" }),
    /record address is currently unavailable/u
  );
  assert.equal(recordUrls.length, 0);
});

const listingInit: { current?: RequestInit } = {};

/** A fetch stub: the owner listing answers with `listing`, every other path is recorded and answers a record. */
function stubFetch(
  t: TestContext,
  listing: () => Response | Promise<Response>
): URL[] {
  const recordUrls: URL[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/owner/connections") {
      listingInit.current = init;
      return await listing();
    }
    recordUrls.push(url);
    return Response.json({ id: "rec_1", data: {} });
  });
  return recordUrls;
}

for (const status of [404, 500, 502, 503]) {
  test(`getRecord sends no record request when the owner listing fails with ${status}`, async (t) => {
    const { getRecord } = await client;
    const recordUrls = stubFetch(t, () => new Response("down", { status }));
    await assert.rejects(getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" }));
    assert.equal(recordUrls.length, 0);
  });
}

test("getRecord sends no record request when the owner listing cannot be reached", async (t) => {
  const { getRecord } = await client;
  const recordUrls = stubFetch(t, () => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" }));
  assert.equal(recordUrls.length, 0);
});

test("getRecord sends no record request when the owner listing is not the expected shape", async (t) => {
  const { getRecord } = await client;
  const recordUrls = stubFetch(t, () => Response.json({ unexpected: true }));
  await assert.rejects(getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" }));
  assert.equal(recordUrls.length, 0);
});

for (const status of [401, 403]) {
  test(`getRecord surfaces an auth error ${status} from the owner listing and does not fall back`, async (t) => {
    const { getRecord } = await client;
    const recordUrls = stubFetch(t, () => new Response("no", { status }));
    await assert.rejects(
      getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" }),
      (error: unknown) => error instanceof ResourceServerHttpError && error.status === status
    );
    assert.equal(recordUrls.length, 0, "no record read is made with the stored id");
  });
}

test("getRecord surfaces a failed session check and does not fall back", async (t) => {
  const { getRecord } = await client;
  const recordUrls = stubFetch(t, () => Response.json({ data: [] }));
  verifySession = async () => {
    throw new Error("NEXT_REDIRECT");
  };
  try {
    await assert.rejects(getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" }), /NEXT_REDIRECT/u);
  } finally {
    verifySession = async () => {};
  }
  assert.equal(recordUrls.length, 0);
});

test("getRecord uses the owner listing's handle when it has one", async (t) => {
  const { getRecord } = await client;
  const recordUrls = stubFetch(t, () => Response.json({ data: [{ connection_id: "cin_stored", instance_id: "inst_handle" }] }));
  await getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" });
  assert.equal(recordUrls[0]?.searchParams.get("instance_id"), "inst_handle");
  assert.equal(recordUrls[0]?.searchParams.has("connection_id"), false);
});

const malformedListings: Array<[string, unknown]> = [
  ["data is an object", { data: {} }],
  ["data is a string", { data: "rows" }],
  ["a row is null", { data: [null] }],
  ["a row is a number", { data: [42] }],
  ["a matching row has an object instance_id", { data: [{ connection_id: "cin_stored", instance_id: { evil: 1 } }] }],
  ["a matching row has an empty instance_id", { data: [{ connection_id: "cin_stored", instance_id: "" }] }],
  ["a matching row has a whitespace-only instance_id", { data: [{ connection_id: "cin_stored", instance_id: "   " }] }],
  ["a matching row has a tab-and-newline instance_id", { data: [{ connection_id: "cin_stored", instance_id: "\t\n" }] }],
  ["a matching row has an instance_id with leading whitespace", { data: [{ connection_id: "cin_stored", instance_id: " inst_handle" }] }],
  ["a matching row has an instance_id with trailing whitespace", { data: [{ connection_id: "cin_stored", instance_id: "inst_handle\n" }] }],
  ["the body is an array", [{ connection_id: "cin_stored", instance_id: "inst_handle" }]],
];

for (const [label, body] of malformedListings) {
  test(`getRecord ignores a well-formed JSON listing that is malformed: ${label}`, async (t) => {
    const { getRecord } = await client;
    const recordUrls = stubFetch(t, () => Response.json(body));
    await assert.rejects(getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" }));
    assert.equal(recordUrls.length, 0, "no unvalidated selector is forwarded");
  });
}

test("getRecord skips a malformed row and still uses a valid matching row", async (t) => {
  const { getRecord } = await client;
  const recordUrls = stubFetch(t, () =>
    Response.json({ data: [null, 7, { connection_id: "cin_stored", instance_id: "inst_handle" }] })
  );
  await getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" });
  assert.equal(recordUrls[0]?.searchParams.get("instance_id"), "inst_handle");
});

test("getRecord keeps scanning past a matching row whose handle is blank and uses a later valid one", async (t) => {
  const { getRecord } = await client;
  const recordUrls = stubFetch(t, () =>
    Response.json({
      data: [
        { connection_id: "cin_stored", instance_id: "  " },
        { connection_id: "cin_stored", instance_id: "inst_handle" },
      ],
    })
  );
  await getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" });
  assert.equal(recordUrls[0]?.searchParams.get("instance_id"), "inst_handle");
});

test("the owner listing is fetched without following redirects", async (t) => {
  const { getRecord } = await client;
  listingInit.current = undefined;
  stubFetch(t, () => Response.json({ data: [] }));
  await assert.rejects(getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" }));
  const seen: RequestInit | undefined = (listingInit as { current?: RequestInit }).current;
  assert.equal(seen?.redirect, "manual");
});

for (const status of [301, 302, 303, 307, 308]) {
  test(`getRecord rethrows a ${status} redirect from the owner listing instead of falling back`, async (t) => {
    const { getRecord } = await client;
    const recordUrls = stubFetch(t, () => new Response(null, { headers: { location: "/owner/login" }, status }));
    await assert.rejects(
      getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" }),
      (error: unknown) => error instanceof ResourceServerHttpError && error.status === status
    );
    assert.equal(recordUrls.length, 0);
  });
}

test("getRecord rethrows a 200 HTML page from the owner listing instead of treating it as malformed data", async (t) => {
  const { getRecord } = await client;
  const recordUrls = stubFetch(
    t,
    () => new Response("<html>Sign in</html>", { headers: { "content-type": "text/html" }, status: 200 })
  );
  await assert.rejects(getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" }), SyntaxError);
  assert.equal(recordUrls.length, 0);
});

for (const status of [400, 409, 429]) {
  test(`getRecord rethrows ${status} from the owner listing without another request`, async (t) => {
    const { getRecord } = await client;
    const recordUrls = stubFetch(t, () => new Response("no", { status }));
    await assert.rejects(
      getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" }),
      (error: unknown) => error instanceof ResourceServerHttpError && error.status === status
    );
    assert.equal(recordUrls.length, 0);
  });
}

// The redirect option belongs to the owner listing alone: the other fetchers in this module read their own options
// and must keep working and keep following the server's own redirects.
for (const call of ["searchRecordsLexical", "searchRecordsSemantic", "searchRecordsHybrid"] as const) {
  test(`${call} still works and sets no redirect option`, async (t) => {
    const mod = await client;
    let init: RequestInit | undefined;
    t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, requestInit?: RequestInit) => {
      init = requestInit;
      return Response.json({ data: [], has_more: false, object: "list" });
    });
    await mod[call]("hello");
    assert.ok(init, "the request was made");
    assert.equal("redirect" in (init ?? {}), false);
  });
}

for (const [label, row] of [
  ["revoked", { connection_id: "cin_stored", status: "revoked", revoked_at: "2026-12-01T00:00:00Z" }],
  ["inactive", { connection_id: "cin_stored", status: "paused", revoked_at: null }],
] as const) {
  test(`getRecord reports an ended connection (${label}) as gone, without a record request`, async (t) => {
    const { getRecord, OwnerRecordConnectionEndedError } = await client;
    const recordUrls = stubFetch(t, () => Response.json({ data: [row] }));
    await assert.rejects(
      getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" }),
      OwnerRecordConnectionEndedError
    );
    assert.equal(recordUrls.length, 0);
  });
}

test("a search in a part of the data carries its scope, and a search of everything none", async (t) => {
  const { searchRecordsHybrid, searchRecordsLexical } = await client;
  const sent: (string | null)[] = [];
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(new Headers(init?.headers).get("x-dc-search-scope"));
    return Response.json({ data: [], has_more: false, object: "list" });
  });
  const everything = { connections: [], excludeConnections: [], excludeStreams: [], streams: [] };
  const scope = { ...everything, connections: ["cin_a"], excludeStreams: ["caf\u00e9"] };
  for (const search of [searchRecordsLexical, searchRecordsHybrid]) {
    await search("q", { scope });
    await search("q", { scope: everything });
  }
  assert.deepEqual(sent.map((header) => header && JSON.parse(decodeURIComponent(header))), [scope, null, scope, null]);
});

test("the server accepts every parameter that the console sends with a search", async (t) => {
  const { searchRecordsHybrid, searchRecordsLexical } = await client;
  const operations = "../../../../../../reference-implementation/operations";
  const { parseSearchLexicalParams } = await import(`${operations}/rs-search-lexical/index.ts`);
  const { parseSearchHybridParams } = await import(`${operations}/rs-search-hybrid/index.ts`);
  let query: Record<string, string> = {};
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    query = Object.fromEntries(new URL(String(input)).searchParams);
    return Response.json({ data: [], has_more: false, object: "list" });
  });
  await searchRecordsLexical("q", { cursor: "c", limit: 25, streams: ["notes"] });
  assert.deepEqual(Object.keys(query).sort(), ["cursor", "limit", "q", "streams"]);
  assert.doesNotThrow(() => parseSearchLexicalParams(query));
  await searchRecordsHybrid("q", { limit: 25, streams: ["notes"] });
  assert.deepEqual(Object.keys(query).sort(), ["limit", "q", "streams"]);
  assert.doesNotThrow(() => parseSearchHybridParams(query));
});
