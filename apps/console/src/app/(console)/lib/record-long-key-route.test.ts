// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { mock, type TestContext } from "node:test";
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

/** Follow the address Explore builds for `key` on the second account through the record route, over a stubbed server. */
async function openRecord(t: TestContext, key: string) {
  const requests: URL[] = [];
  const unexpected: string[] = [];
  const recordPath = `/v1/streams/threads/records/${encodeURIComponent(key)}`;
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
      case "/_ref/connections":
        assert.equal(url.searchParams.get("connector_id"), "gmail");
        return Response.json({
          data: MAILS.map((mail) => ({ connector_instance_id: mail.connection_id, status: "active" })),
          object: "list",
        });
      case "/_ref/connectors": {
        if (url.searchParams.get("profile") === "identity_inventory") {
          assert.equal(url.searchParams.get("connector_id"), "gmail");
          return Response.json({ data: MAILS, has_more: false, object: "list" });
        }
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
      case recordPath:
        return url.searchParams.get("instance_id") === "handle_second"
          ? Response.json({
              id: key,
              data: { id: key, subject: "Quarterly planning" },
              emitted_at: "2026-12-04T10:00:00Z",
              instance_id: "handle_second",
            })
          : new Response(JSON.stringify({ error: { code: "not_found", message: "Record not found" } }), {
              headers: { "content-type": "application/json" },
              status: 404,
            });
      // The stream's field permissions: without them the page does not show the record.
      case "/v1/streams/threads":
        return Response.json({ expand_capabilities: [], field_capabilities: { id: { granted: true }, subject: { granted: true } } });
      default:
        unexpected.push(url.pathname);
        return new Response(JSON.stringify({ error: { code: "not_found", message: "Not found" } }), {
          headers: { "content-type": "application/json" },
          status: 404,
        });
    }
  });
  // The address Explore builds for the second account's record, parsed as a browser would, then followed.
  const href = dashboardRoutes.record("cin_second_mail", "threads", key);
  const [, , connector, stream, recordKey] = new URL(href, "http://localhost").pathname.split("/");
  const { default: RecordDetailPage } = await import("../data-sources/[connector]/[stream]/[recordKey]/page.tsx");
  const page = await RecordDetailPage({
    params: Promise.resolve({ connector: connector ?? "", recordKey: recordKey ?? "", stream: stream ?? "" }),
  });
  return { page, reads: requests.filter((url) => url.pathname === recordPath), unexpected };
}

/** Whether the page the route built carries `needle` anywhere in its elements' text or props (the page is not rendered here). */
function holdsText(node: unknown, needle: string, depth = 0): boolean {
  if (depth > 12 || node === null || node === undefined) {
    return false;
  }
  if (typeof node === "string") {
    return node.includes(needle);
  }
  if (Array.isArray(node)) {
    return node.some((child) => holdsText(child, needle, depth + 1));
  }
  if (typeof node === "object") {
    return Object.entries(node as Record<string, unknown>).some(
      ([name, value]) => name !== "_owner" && name !== "_store" && holdsText(value, needle, depth + 1)
    );
  }
  return false;
}

test("the address Explore builds for a Gmail thread opens that thread, not the first Gmail account's", async (t) => {
  const { page, reads, unexpected } = await openRecord(t, KEY);
  assert.deepEqual(unexpected, [], "the page asked only for what this test stubs");
  assert.equal(reads.length, 1, "the record was read once, by its exact key");
  assert.equal(reads[0]?.searchParams.get("instance_id"), "handle_second", "under the second connection");
  assert.ok(holdsText(page, "Quarterly planning"), "the page holds the record that was read");
});

test("a key with / ? # % in it survives the address and is read by exactly that key", async (t) => {
  const key = "a/b?c#d%e";
  const { page, reads, unexpected } = await openRecord(t, key);
  assert.deepEqual(unexpected, []);
  assert.equal(reads.length, 1);
  assert.equal(reads[0]?.searchParams.get("instance_id"), "handle_second");
  assert.ok(holdsText(page, "Quarterly planning"), "the page holds the record that was read");
});
