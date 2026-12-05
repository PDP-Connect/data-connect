// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mock, test } from "node:test";

let requestUrl = "";
const client = (async () => {
  mock.module("server-only", { exports: {} });
  mock.module("./owner-token.ts", {
    exports: {
      getOwnerToken: async () => "owner-token",
      getRsInternalUrl: () => "http://resource.invalid",
    },
  });
  mock.module("./verify-session.ts", { exports: { verifyDashboardSession: async () => {} } });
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
