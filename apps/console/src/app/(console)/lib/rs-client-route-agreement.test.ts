// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mock, test } from "node:test";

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

test("getRecord sends the stored id as connection_id when the owner listing has no handle for it", async (t) => {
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

  await getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" });

  assert.equal(recordUrls.length, 1);
  assert.equal(recordUrls[0]?.pathname, "/v1/streams/messages/records/rec_1");
  assert.equal(recordUrls[0]?.searchParams.get("connection_id"), "cin_stored");
  assert.equal(recordUrls[0]?.searchParams.has("connector_instance_id"), false);
  assert.equal(recordUrls[0]?.searchParams.has("instance_id"), false);
});

/** A fetch stub: the owner listing answers with `listing`, every other path is recorded and answers a record. */
function stubFetch(
  t: Parameters<Parameters<typeof test>[1]>[0],
  listing: () => Response | Promise<Response>
): URL[] {
  const recordUrls: URL[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/owner/connections") {
      return await listing();
    }
    recordUrls.push(url);
    return Response.json({ id: "rec_1", data: {} });
  });
  return recordUrls;
}

for (const status of [404, 500, 502, 503]) {
  test(`getRecord falls back to connection_id when the owner listing fails with ${status}`, async (t) => {
    const { getRecord } = await client;
    const recordUrls = stubFetch(t, () => new Response("down", { status }));
    const record = await getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" });
    assert.equal(record.id, "rec_1");
    assert.equal(recordUrls.length, 1);
    assert.equal(recordUrls[0]?.searchParams.get("connection_id"), "cin_stored");
    assert.equal(recordUrls[0]?.searchParams.has("instance_id"), false);
  });
}

test("getRecord falls back to connection_id when the owner listing cannot be reached", async (t) => {
  const { getRecord } = await client;
  const recordUrls = stubFetch(t, () => {
    throw new TypeError("fetch failed");
  });
  await getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" });
  assert.equal(recordUrls[0]?.searchParams.get("connection_id"), "cin_stored");
});

test("getRecord falls back to connection_id when the owner listing is not the expected shape", async (t) => {
  const { getRecord } = await client;
  const recordUrls = stubFetch(t, () => Response.json({ unexpected: true }));
  await getRecord("gmail", "messages", "rec_1", { connectorInstanceId: "cin_stored" });
  assert.equal(recordUrls[0]?.searchParams.get("connection_id"), "cin_stored");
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
