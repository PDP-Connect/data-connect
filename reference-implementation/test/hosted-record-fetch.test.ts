// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createHostedRecordFetch } from "../server/hosted-record-fetch.ts";

test("hosted field continuations use the approved handle and keep their existing response shape", async () => {
  const origin = "http://localhost:8080";
  const path = "/v1/streams/mail/records/one/field-window";
  const request = createHostedRecordFetch(origin, async (token) => {
    assert.equal(token, "client-token");
    return {
      active: true,
      client_id: "app",
      grant: { source: { id: "mail-source" }, streams: [{ name: "mail", instance_ids: ["stored-id"] }] },
      pdpp_instance_bindings: [{ source_id: "mail-source", stream: "mail", instance_id: "public-handle", rs_instance: "stored-id" }],
      pdpp_token_kind: "client",
      subject_id: "subject",
    };
  }, async (input) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, path);
    assert.equal(url.searchParams.get("instance_id"), "public-handle");
    assert.equal(url.searchParams.get("connection_id"), null);
    assert.equal(url.searchParams.get("offset"), "12");
    return Response.json({
      instance_id: "public-handle",
      object: "field_window",
      record_id: "one",
      url: url.pathname + url.search,
      window: { offset: 12, text: "remaining text" },
    });
  });
  const response = await request(`${origin}${path}?connection_id=stored-id&offset=12`, {
    method: "GET",
    headers: { Authorization: "Bearer client-token" },
  });
  assert.deepEqual(await response.json(), {
    object: "field_window",
    record_id: "one",
    url: path,
    window: { offset: 12, text: "remaining text" },
  });
});
