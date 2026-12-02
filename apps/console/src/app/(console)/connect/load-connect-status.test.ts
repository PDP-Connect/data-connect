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

test("an HTTPS client id with no server-verified domain stays unverified and shows no address", async () => {
  clientId = "https://real.example/metadata";
  const status = await (await loader).loadAppsForConnect("chatgpt");
  assert.deepEqual(status.approvalClients.request, { place: "", verified: false });
});

test("opaque client ids show no address", async () => {
  clientId = "opaque-client";
  const status = await (await loader).loadAppsForConnect("chatgpt");
  assert.deepEqual(status.approvalClients.request, { place: "", verified: false });
});
