// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";

let clientId = "https://real.example/metadata";
mock.module("server-only", { namedExports: {} });
mock.module("../lib/ref-client.ts", { namedExports: {
  listAppAccess: async () => ({ data: [{ client_id: clientId, client_name: "ChatGPT", return_host: "return.example" }] }),
  listPendingApprovals: async () => ({ data: [{ approval_id: "request", client_id: clientId }] }),
  getPendingApprovalReview: async () => ({ kind: "consent", approval_review: { client: {
    client_id: clientId, registration_mode: "client_id_metadata_document", client_display: { name: "ChatGPT" },
  } } }),
} });
const loader = import("./load-connect-status.ts");

test("HTTPS metadata registration without server domain trust stays unverified", async () => {
  clientId = "https://real.example/metadata";
  const status = await (await loader).loadAppsForConnect("chatgpt");
  assert.deepEqual(status.approvalClients.request, { place: "real.example", verified: false });
});

test("opaque client ids do not borrow the stored return address", async () => {
  clientId = "opaque-client";
  const status = await (await loader).loadAppsForConnect("chatgpt");
  assert.deepEqual(status.approvalClients.request, { place: "no address given", verified: false });
});
