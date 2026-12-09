// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";

let clientId = "https://real.example/metadata";
mock.module("server-only", { namedExports: {} });
mock.module("../lib/ref-client.ts", { namedExports: {
  listAppAccess: async () => ({ data: [{ client_id: clientId, client_name: "ChatGPT", client_name_source: "stored", return_host: "return.example", return_host_from: "web_redirect", returns_to_this_computer: false, reads_last_7_days: 0, sources: [] }] }),
  listPendingApprovals: async () => ({ data: [{ approval_id: "request", client_id: clientId, kind: "consent", created_at: "2026-12-08T10:00:00Z", client: null }] }),
  getPendingApprovalReview: async () => ({ kind: "consent", approval_review: { client: {
    client_id: clientId, registration_mode: "client_id_metadata_document", client_display: { name: "ChatGPT" },
  } } }),
} });
const loader = import("./load-connect-status.ts");
const statusModule = import("./connect-status.ts");

test("an HTTPS client id with no server-verified domain stays unverified and shows no address", async () => {
  clientId = "https://real.example/metadata";
  const status = await (await loader).loadAppsForConnect("chatgpt");
  const [app] = (await statusModule).connectionApps(status);
  assert.deepEqual([app?.place, app?.verified, app?.verifiedHost], ["no address given", false, null]);
});

test("opaque client ids show no address", async () => {
  clientId = "opaque-client";
  const status = await (await loader).loadAppsForConnect("chatgpt");
  const [app] = (await statusModule).connectionApps(status);
  assert.deepEqual([app?.place, app?.verified, app?.verifiedHost], ["no address given", false, null]);
});
