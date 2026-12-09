// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Risk: the page offered Allow for a request it could not tie to the one asked for (another kind, another id), and
// leaned on the pending list for what it showed. Oracle: the page's markup for each way the list read can end.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../../history/server-day.ts", import.meta.url).href, {
  namedExports: {
    readPersonClock: async () => ({ offset: 0 }),
    readPersonDateSettings: async () => ({ language: "en-US", zone: 0 }),
    readPersonLanguage: async () => "en-US",
    readPersonOffset: async () => 0,
    readPersonZone: async () => 0,
    readReportedPersonClock: async () => null,
  },
});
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

let review: Record<string, unknown> = {
  approval_id: "apr_dev",
  client_id: "client_dev",
  created_at: "2026-08-11T12:00:00.000Z",
  expires_at: "2026-08-11T12:10:00.000Z",
  kind: "owner_device",
  object: "approval_review",
};
type Listed = { data: Record<string, unknown>[] } | "fails";
let listed: Listed = "fails";
class RefNotFoundError extends Error {}
mock.module(new URL("../../../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    RefNotFoundError,
    findApprovalOutcome: async () => null,
    getPendingApprovalReview: async () => review,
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
const owner = (extra: Record<string, unknown> = {}) => ({ approval_id: "apr_dev", client_id: "client_dev", kind: "owner_device", object: "approval", created_at: "2026-08-11T12:00:00.000Z", ...extra });
const desk = { display_name: "Desk Helper", registered_at: null, return_host: null, verified_domain: null };

test("a pending list that fails or misses the request still leaves the exact request's id, and the code is checked by the server", async () => {
  for (const state of ["fails", { data: [] }, { data: [owner({ approval_id: "apr_other" })] }] as Listed[]) {
    listed = state;
    const html = await render("1");
    assert.match(html, /client_dev/);
    assert.match(html.replace(/&#x27;/g, "'"), /An app that gave no name\./);
    // The owner types the code; the page never knows one.
    assert.match(html, /name="typed_code"/);
    assert.doesNotMatch(html, /user_code/);
  }
});

test("a request listed as another kind than the exact lookup says cannot be allowed", async () => {
  listed = { data: [owner({ kind: "consent", client: desk })] };
  const html = await render();
  assert.ok(!offersAllow(html));
  assert.doesNotMatch(html, /Desk Helper/);
});

test("a request whose exact lookup returned another id cannot be allowed", async () => {
  listed = { data: [owner({ client: desk })] };
  review = { ...review, approval_id: "apr_someone_else" };
  try {
    assert.ok(!offersAllow(await render()));
  } finally {
    review = { ...review, approval_id: "apr_dev" };
  }
});

test("when the list and the exact lookup agree, the name is shown and Allow is offered", async () => {
  listed = { data: [owner({ client: desk })] };
  const html = await render();
  assert.ok(offersAllow(html));
  assert.match(html, /Desk Helper/);
});


test("an identity listed for a different client is never displayed on device approval", async () => {
  listed = { data: [owner({ client_id: "some_other_client", client: { ...desk, verified_domain: "desk.example" } })] };
  const html = await render();
  assert.doesNotMatch(html, /Desk Helper|desk\.example/);
  assert.match(html, /Approve only if you started this yourself a moment ago\./);
});
