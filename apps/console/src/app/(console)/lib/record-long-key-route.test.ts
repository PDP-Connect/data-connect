// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { mock } from "node:test";
import * as React from "react";
import { dashboardRoutes } from "@pdpp/operator-ui/components/views/routes";

Object.assign(globalThis, { React });
mock.module("server-only", { exports: {} });
mock.module("next/headers", {
  exports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers({ host: "localhost" }) },
});
class NotFound extends Error {}
const navigation = createRequire(import.meta.url)("next/navigation");
mock.module("next/navigation", {
  exports: {
    ...navigation,
    notFound(): never {
      throw new NotFound("notFound");
    },
  },
});

// A Gmail thread's key is a 19-digit number: longer than a JavaScript number keeps exactly.
const KEY = "1883711026492001559";

const MAILS = [
  { connection_id: "cin_first_mail", display_name: "First mail" },
  { connection_id: "cin_second_mail", display_name: "Second mail" },
].map((mail) => ({ ...mail, connector_display_name: "Gmail", connector_id: "gmail" }));

test("the address Explore builds for a Gmail thread opens that thread, not the first Gmail account's", async (t) => {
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
            {
              connection_id: "cin_first_mail",
              connector_id: "gmail",
              connector_display_name: "Gmail",
              display_name: "First mail",
              instance_id: "handle_first",
            },
            {
              connection_id: "cin_second_mail",
              connector_id: "gmail",
              connector_display_name: "Gmail",
              display_name: "Second mail",
              instance_id: "handle_second",
            },
          ],
        });
      case "/_ref/connectors": {
        // The reference resolves the connection named in the address, and only that one.
        const wanted = url.searchParams.get("connection");
        return Response.json({
          data: MAILS.filter((mail) => mail.connection_id === wanted),
          has_more: false,
          object: "list",
        });
      }
      case "/_ref/connector-manifests":
        return Response.json({ data: [], unreadable_connector_ids: [] });
      case `/v1/streams/threads/records/${KEY}`:
        return url.searchParams.get("instance_id") === "handle_second"
          ? Response.json({ id: KEY, data: { id: KEY }, emitted_at: "2026-12-04T10:00:00Z", instance_id: "handle_second" })
          : new Response(JSON.stringify({ error: { code: "not_found", message: "Record not found" } }), {
              headers: { "content-type": "application/json" },
              status: 404,
            });
      default:
        // Metadata and manifest reads: the page treats these as optional.
        return new Response(JSON.stringify({ error: { code: "not_found", message: "Not found" } }), {
          headers: { "content-type": "application/json" },
          status: 404,
        });
    }
  });
  // The address Explore builds for the second account's record, followed through the record route.
  const href = dashboardRoutes.record("cin_second_mail", "threads", KEY);
  const [, , connector, stream, recordKey] = href.split("/");
  const { default: RecordDetailPage } = await import("../data-sources/[connector]/[stream]/[recordKey]/page.tsx");
  await RecordDetailPage({
    params: Promise.resolve({ connector: connector ?? "", recordKey: recordKey ?? "", stream: stream ?? "" }),
  });
  const reads = requests.filter((url) => url.pathname === `/v1/streams/threads/records/${KEY}`);
  assert.ok(reads.length > 0, "the record was read by its exact key");
  assert.ok(
    reads.every((url) => url.searchParams.get("instance_id") === "handle_second"),
    "every read of the record was under the second connection"
  );
});
