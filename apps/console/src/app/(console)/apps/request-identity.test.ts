// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import type { PendingApprovalClient } from "../lib/ref-client.ts";
import { requestIdentityUnreadable } from "./request-identity.ts";

const CLIENT: PendingApprovalClient = { display_name: "Notes", registered_at: null, return_host: "notes.example", verified_domain: null };

test("a consent request that names an app but has no facts about it could not be checked", () => {
  assert.equal(requestIdentityUnreadable({ client: null, client_id: "notes", kind: "consent" }), true);
  assert.equal(requestIdentityUnreadable({ client: CLIENT, client_id: "notes", kind: "consent" }), false);
});

test("a request that names no app is an app that gave no name, not an unreadable one", () => {
  assert.equal(requestIdentityUnreadable({ client: null, client_id: "", kind: "consent" }), false);
  assert.equal(requestIdentityUnreadable({ client: null, client_id: null, kind: "consent" }), false);
});

test("when the approvals list could not be read, no consent request can be checked", () => {
  assert.equal(requestIdentityUnreadable({ client: null, client_id: "", kind: "consent" }, true), true);
  assert.equal(requestIdentityUnreadable({ client: CLIENT, client_id: "notes", kind: "consent" }, true), false, "a request whose own facts were read stays checked");
});

test("an owner-device request carries no app facts by design, so it is never unreadable", () => {
  assert.equal(requestIdentityUnreadable({ client: null, client_id: "owner_cli", kind: "owner_device" }, true), false);
});
