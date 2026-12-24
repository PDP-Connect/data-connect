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
// The lookups the page makes, in the order they started; and a gate that holds the pending list's answer.
const started: string[] = [];
let listGate: Promise<void> | null = null;
mock.module(new URL("../../../history/server-day.ts", import.meta.url).href, {
  namedExports: {
    readPersonClock: async () => ({ offset: 0 }),
    readPersonDateSettings: async () => { started.push("person"); return { language: "en-US", zone: 0 }; },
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
  namedExports: { loadGrantConnectorManifests: async () => { started.push("manifests"); return { manifests: [], unavailable: false }; } },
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
let reviewRefusal: Error | null = null;
class RefNotFoundError extends Error {}
mock.module(new URL("../../../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    RefNotFoundError,
    findApprovalOutcome: async () => null,
    getPendingApprovalReview: async () => { started.push("review"); if (reviewRefusal) throw reviewRefusal; return review; },
    listPendingApprovals: async () => {
      started.push("list");
      if (listGate) await listGate;
      if (listed === "fails") throw new Error("list failed");
      return listed;
    },
  },
});

async function render(confirm = "", approvalError = "") {
  const { default: Page } = await import("./page.tsx");
  const search = { ...(confirm ? { confirm } : {}), ...(approvalError ? { approval_error: approvalError } : {}) };
  return renderToStaticMarkup(await Page({ params: Promise.resolve({ approvalId: "apr_dev" }), searchParams: Promise.resolve(search) }));
}
const offersAllow = (html: string) => />Allow</.test(html) || /confirm=1/.test(html);
const owner = (extra: Record<string, unknown> = {}) => ({ approval_id: "apr_dev", client_id: "client_dev", kind: "owner_device", object: "approval", created_at: "2026-08-11T12:00:00.000Z", ...extra });
const desk = { display_name: "Desk Helper", registered_at: null, return_host: null, verified_domain: null };

test("a pending list that fails or misses the request still leaves the exact request’s id, and the code is checked by the server", async () => {
  for (const state of ["fails", { data: [] }, { data: [owner({ approval_id: "apr_other" })] }] as Listed[]) {
    listed = state;
    const html = await render("1");
    assert.match(html, /client_dev/);
    assert.match(html, /An app that gave no name\./);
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

// A single-source consent request: the saved review keeps the name the request gave, which is not a read of who asks now.
const consentReview = {
  approval_id: "apr_dev",
  approval_review: {
    access_mode: "continuous",
    ai_training_consented: false,
    client: { client_display: { name: "Concert Finder" }, client_id: "client_dev", registration_mode: "pre_registered_public" },
    expires_at: "2026-08-11T12:10:00.000Z",
    client_claims: {},
    purpose_code: "https://pdpp.dev/purpose/ai_training",
    purpose_description: "Rank concerts.",
    resolved_streams: [{ fields: ["name"], instance_ids: ["cin_music_primary"], name: "top_artists", resources: [] }],
    retention: { max_duration: "P30D", on_expiry: "delete" },
    selection_preset: "music-profile",
    source: { id: "spotify", kind: "connector" },
    source_declaration: {
      accepted_revision_reference: "rev-1", digest: "sha256:d", publisher_attribution: { id: "https://p.example/f", status: "unverified" },
      resource_authority: { authority_binding: "https://spotify.example/pdpp", status: "verified" }, version: "reference.source-declaration.v1",
    },
    subject: { id: "owner_local" },
    version: "reference.approval-review.v1",
  },
  approval_review_revision: "reference.approval-review.v1:sha256:r",
  batch: false,
  kind: "consent",
  object: "approval_review",
  request_uri: "urn:pdpp:pending-consent:dc_reviewed",
};
const consentRow = (extra: Record<string, unknown> = {}) => ({ approval_id: "apr_dev", client_id: "client_dev", kind: "consent", object: "approval", batch: false, created_at: "2026-08-11T12:00:00.000Z", ...extra });
const couldNotCheck = (html: string) => {
  assert.match(html, /DataConnect can’t tell where you go after you approve\./);
  assert.match(html, /<h1[^>]*>An app wants to read /);
  assert.doesNotMatch(html, /Could not check who is asking|No address given|go back to|verified at/);
};

test("a consent request listed with no client read says it could not check who asks", async () => {
  const saved = review;
  review = consentReview;
  try {
    listed = { data: [consentRow({ client: null })] };
    couldNotCheck(await render());
    listed = "fails";
    couldNotCheck(await render());
    // A client that was read is shown as read.
    listed = { data: [consentRow({ client: { display_name: "Concert Finder", registered_at: null, return_host: "concert.example", verified_domain: null } })] };
    const html = await render();
    assert.match(html, /Says it is Concert Finder\./);
    assert.doesNotMatch(html, /can’t tell where you go/);
    // Nothing vouches for the name, so what the app promises about keeping data is said of "this app".
    assert.match(html, /This app promises to delete its copy after 30 days\./);
    assert.doesNotMatch(html, /Concert Finder promises/);
  } finally {
    review = saved;
  }
});

// Risk: a pending-list row for another app was used as the proof of who is asking, so the request showed as checked
// while its own app had no facts. Oracle: the markup when the only list row belongs to a different app.
test("a list row for another app is no evidence about the request, so the request says it could not check who asks", async () => {
  const saved = review;
  review = consentReview;
  try {
    listed = { data: [consentRow({ client_id: "some_other_client", client: { display_name: "Other Helper", registered_at: null, return_host: "other.example", verified_domain: "other.example" } })] };
    const html = await render();
    couldNotCheck(html);
    assert.doesNotMatch(html, /Other Helper|other\.example/);
    // Only what the request itself says, as a claim.
    assert.match(html, /Says it is Concert Finder\./);
  } finally {
    review = saved;
  }
});

// Risk: pressing Allow for an app the server has no record of ended in a page that said only "This request could not be updated",
// with the server's own words (an error code and a client id) as the reason. Oracle: the markup of the page the person lands on.
test("a request from an app the server has no record of says so, offers only Remove this request, and keeps the raw text under Technical details", async () => {
  const saved = review;
  review = consentReview;
  try {
    listed = { data: [consentRow({ client: null })] };
    for (const raw of ["invalid_client: Unknown client_id", "Unknown client_id: https://app.example/id.json"]) {
      const html = (await render("", raw)).replace(/&#x2019;/g, "\u2019");
      assert.match(html, /This server has no record of the app that sent this request\. Start again from the app\./);
      assert.match(html, /This request can\u2019t be approved/);
      assert.match(html, />Remove this request</);
      assert.doesNotMatch(html, />Allow<|>Don’t allow<|confirm=1|could not be updated/);
      assert.equal((html.match(/<button/g) ?? []).length, 1);
      // The raw text is only inside the folded Technical details.
      const [shown = "", folded = ""] = html.split(/<details[^>]*>/);
      assert.doesNotMatch(shown, /client_id/);
      assert.match(folded, /Technical details/);
      assert.ok(folded.includes(raw), `the raw text is under Technical details: ${raw}`);
    }
    // Any other failure keeps its own page.
    const other = await render("", "Consent approval failed (500).");
    assert.match(other, /could not be updated/);
    assert.doesNotMatch(other, /no record of the app/);
  } finally {
    review = saved;
  }
});

test("the page starts every lookup at once, so a slow pending list does not hold the others back", async () => {
  listed = { data: [owner({ client: desk })] };
  let release = () => {};
  listGate = new Promise<void>((resolve) => { release = resolve; });
  started.length = 0;
  try {
    const { default: Page } = await import("./page.tsx");
    const rendering = Page({ params: Promise.resolve({ approvalId: "apr_dev" }), searchParams: Promise.resolve({}) });
    // Let every lookup the page makes without waiting on the list begin, while the list is still unanswered.
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    assert.deepEqual([...started].sort(), ["list", "manifests", "person", "review"], "all four lookups began before the list answered");
    release();
    assert.match(renderToStaticMarkup(await rendering), /Desk Helper/);
  } finally {
    listGate = null;
  }
});

test("a lookup the page does not need, and that fails, is not raised: a damaged request still shows only its dismissal", async () => {
  listed = { data: [owner({ kind: "consent", damaged: true })] };
  const before = review;
  review = null as never;
  try {
    const html = await render();
    assert.ok(!offersAllow(html));
  } finally {
    review = before;
  }
});

test("a request with several accounts and none named goes to the server's page, which asks which one", async () => {
  listed = { data: [] };
  reviewRefusal = Object.assign(new Error("Choose which account to share on the approval page"), {
    bodyText: JSON.stringify({ error: { code: "account_choice_required" } }),
  });
  await assert.rejects(render(), (error: { digest?: string }) => error.digest?.includes("/consent?approval_id=apr_dev") === true);
  reviewRefusal = null;
});
