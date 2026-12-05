// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Risk: the page learns the device code only from the pending list. When that read fails or does not hold the
// request, the page must not offer Allow. Oracle: the page's markup for each way the list read can end.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../load-grant-connector-manifests.ts", import.meta.url).href, {
  namedExports: { loadGrantConnectorManifests: async () => ({ manifests: [], unavailable: false }) },
});
const noop = async () => undefined;
mock.module(new URL("../../pending-actions.ts", import.meta.url).href, {
  namedExports: { approveReviewedPendingApprovalAction: noop, denyPendingApprovalAction: noop },
});

type Listed = { data: Record<string, unknown>[] } | "fails";
let listed: Listed = "fails";
class RefNotFoundError extends Error {}
mock.module(new URL("../../../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    RefNotFoundError,
    findApprovalOutcome: async () => null,
    getPendingApprovalReview: async () => ({
      approval_id: "apr_dev",
      client_id: "client_dev",
      created_at: "2026-08-11T12:00:00.000Z",
      expires_at: "2026-08-11T12:10:00.000Z",
      kind: "owner_device",
      object: "approval_review",
    }),
    listPendingApprovals: async () => {
      if (listed === "fails") throw new Error("list failed");
      return listed;
    },
  },
});

async function render(confirm = "") {
  const { default: Page } = await import("./page.tsx");
  return renderToStaticMarkup(await Page({ params: Promise.resolve({ approvalId: "apr_dev" }), searchParams: Promise.resolve(confirm ? { confirm } : {}) }));
}
const offersAllow = (html: string) => />Allow</.test(html) || /confirm=1/.test(html);
const owner = (extra: Record<string, unknown> = {}) => ({ approval_id: "apr_dev", kind: "owner_device", object: "approval", created_at: "2026-08-11T12:00:00.000Z", ...extra });

test("when the pending list cannot be read, or does not hold the request, Allow is not offered", async () => {
  listed = "fails";
  assert.ok(!offersAllow(await render()));
  assert.ok(!offersAllow(await render("1")));
  listed = { data: [owner({ approval_id: "apr_other", user_code: "AAAA-BBBB" })] };
  assert.ok(!offersAllow(await render()));
  // The request is listed but carries no code.
  listed = { data: [owner({ client: { display_name: "Desk Helper", registered_at: null, return_host: null, verified_domain: null } })] };
  assert.ok(!offersAllow(await render()));
});

test("when the pending list holds the request with its code, Allow is offered beside the code", async () => {
  listed = { data: [owner({ user_code: "WDJB-MJHT", client: { display_name: "Desk Helper", registered_at: null, return_host: null, verified_domain: null } })] };
  const html = await render();
  assert.ok(offersAllow(html));
  assert.match(html, /WDJB-MJHT/);
});
