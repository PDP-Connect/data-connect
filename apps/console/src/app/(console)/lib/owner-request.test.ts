// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { type OwnerRequestHeaders, ownerRequestFields, ownerRequestHeaders } from "./owner-request.ts";

test("a caller's content headers are copied and nothing that can carry a credential is", () => {
  assert.deepEqual(ownerRequestHeaders({ Accept: "application/json", "Content-Type": "application/json", "If-Match": "r1", "x-dc-browse-text": "1" }), {
    Accept: "application/json",
    "Content-Type": "application/json",
    "If-Match": "r1",
    "x-dc-browse-text": "1",
  });
  const smuggled = { Cookie: "pdpp_owner_session=other", authorization: "Bearer other", "x-pdpp-csrf": "x", "content-type": "text/plain" } as unknown as OwnerRequestHeaders;
  assert.deepEqual(ownerRequestHeaders(smuggled), { "content-type": "text/plain" });
  assert.deepEqual(ownerRequestHeaders(undefined), {});
});

test("only the request line and body are copied from the options, and an absent field stays absent", () => {
  const signal = new AbortController().signal;
  const options = { body: "{}", cache: "no-store", method: "POST", signal, headers: { accept: "x" } } as const;
  assert.deepEqual(ownerRequestFields(options), { body: "{}", cache: "no-store", method: "POST", signal });
  assert.deepEqual(ownerRequestFields({}), {});
  assert.deepEqual(ownerRequestFields(), {});
  const passedPastTheType = { method: "GET", credentials: "include", redirect: "manual", headers: { cookie: "x" } } as unknown as Parameters<typeof ownerRequestFields>[0];
  assert.deepEqual(ownerRequestFields(passedPastTheType), { method: "GET" });
});
