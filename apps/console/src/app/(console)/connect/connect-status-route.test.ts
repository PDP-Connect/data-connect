// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";

mock.module("server-only", { namedExports: {} });
const calls: string[] = [];
let sameLabel = false;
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
          registration_mode: id === "ours" ? "client_metadata_document" : "dynamic",
          client_display: {
            name: id === "ours" || sameLabel ? "ChatGPT" : "Another app",
            uri: id === "ours" ? "https://real.example" : "https://other.example",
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
      ["ours", "real.example", true], ["other", "other.example", false],
    ]);
  } finally {
    sameLabel = false;
  }
});
