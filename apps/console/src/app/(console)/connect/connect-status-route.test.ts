// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";

mock.module("server-only", { namedExports: {} });
const calls: string[] = [];
let sameLabel = false;
let unverifiedHttps = false;
let extraRequests = 0;
const SESSION_REDIRECT = /NEXT_REDIRECT/;
let denied = false;
mock.module("../lib/ref-client.ts", {
  namedExports: {
    listAppAccess: () => {
      calls.push("access");
      if (denied) {
        throw new Error("NEXT_REDIRECT");
      }
      return Promise.resolve({ data: [] });
    },
    listPendingApprovals: () => {
      calls.push("approvals");
      return Promise.resolve({
        data: [
          ...Array.from({ length: extraRequests }, (_, index) => ({ approval_id: `extra-${index}`, client_id: `extra-${index}`, kind: "consent", object: "approval", batch: false, created_at: "2026-11-28" })),
          {
            approval_id: "ours",
            client_id: "a",
            kind: "consent",
            object: "approval",
            batch: false,
            created_at: "2026-11-28",
          },
          {
            approval_id: "other",
            client_id: "b",
            kind: "consent",
            object: "approval",
            batch: false,
            created_at: "2026-11-28",
          },
        ],
      });
    },
    getPendingApprovalReview: (id: string) => {
      calls.push(`review:${id}`);
      return Promise.resolve({
        kind: "consent",
        approval_review: { client: {
          client_id: id === "ours" ? "https://real.example/metadata" : "dynamic-client",
          registration_mode: id === "ours" && !unverifiedHttps ? "client_id_metadata_document" : "dynamic",
          client_display: {
            name: id === "ours" || sameLabel ? "ChatGPT" : "Another app",
            uri: id === "ours" ? "https://marketing.example" : "https://other.example",
          },
        } },
      });
    },
  },
});
mock.module("../lib/control-flow.ts", {
  namedExports: {
    rethrowControlFlow: (error: Error) => {
      if (error.message === "NEXT_REDIRECT") {
        throw error;
      }
    },
  },
});
const route = import("../../api/connect-status/route.ts");

test("connection status uses only owner-gated access and approval reads and filters the chosen assistant", async () => {
  const { GET } = await route;
  calls.length = 0;
  const response = await GET(new Request("https://public.example/api/connect-status?app=chatgpt"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const status = await response.json();
  assert.deepEqual(
    status.approvals.map((row: { approval_id: string }) => row.approval_id),
    ["ours"]
  );
  assert.deepEqual(calls, ["access", "approvals", "review:ours", "review:other"]);
});

test("unknown assistant requests read no owner data and session redirects are not swallowed", async () => {
  const { GET } = await route;
  calls.length = 0;
  const response = await GET(new Request("https://public.example/api/connect-status?app=unknown"));
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(calls, []);
  denied = true;
  try {
    await assert.rejects(GET(new Request("https://public.example/api/connect-status?app=chatgpt")), SESSION_REDIRECT);
  } finally {
    denied = false;
  }
});

test("same-label requests retain separate hosts and verification evidence through status projection", async () => {
  const { GET } = await route;
  const { connectionApps } = await import("./connect-status.ts");
  sameLabel = true;
  try {
    const response = await GET(new Request("https://public.example/api/connect-status?app=chatgpt"));
    const apps = connectionApps(await response.json());
    assert.equal(apps.length, 2);
    assert.deepEqual(apps.map(app => [app.pendingId, app.place, app.verified]), [
      ["ours", "real.example", false], ["other", "no address given", false],
    ]);
  } finally {
    sameLabel = false;
  }
});

test("HTTPS client ids without server domain evidence remain unverified and show their own host", async () => {
  const { GET } = await route;
  unverifiedHttps = true;
  try {
    const status = await (await GET(new Request("https://public.example/api/connect-status?app=chatgpt"))).json();
    assert.deepEqual(status.approvalClients.ours, { place: "real.example", verified: false });
  } finally { unverifiedHttps = false; }
});

test("matching requests after twelve unrelated requests are found", async () => {
  const { GET } = await route;
  extraRequests = 13;
  try {
    const status = await (await GET(new Request("https://public.example/api/connect-status?app=chatgpt"))).json();
    assert.deepEqual(status.approvals.map((row: { approval_id: string }) => row.approval_id), ["ours"]);
  } finally { extraRequests = 0; }
});

test("only twelve matching requests are returned with the remaining count", async () => {
  const { GET } = await route;
  extraRequests = 13;
  sameLabel = true;
  try {
    const status = await (await GET(new Request("https://public.example/api/connect-status?app=chatgpt"))).json();
    assert.equal(status.approvals.length, 12);
    assert.equal(status.moreApprovals, 3);
    assert.equal(Object.keys(status.approvalClients).length, 12);
    assert.equal(Object.keys(status.approvalNames).length, 12);
  } finally { extraRequests = 0; sameLabel = false; }
});
