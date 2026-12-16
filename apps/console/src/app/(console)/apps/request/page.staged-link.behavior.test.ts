// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { before, mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { buildPendingConsentAuthorizationUrl } from "../../../../../../../reference-implementation/server/consent-link.ts";
import { CONSENT_LINK_LAYOUTS as LAYOUTS } from "../../../../../../../reference-implementation/test/helpers/consent-link-layouts.ts";

// Risk: the staged request's authorization address was rendered as a link whatever it was. A `javascript:` address
// ran on click; an https address with a second `request_uri`, an extra field, a fragment or sign-in details sent the
// owner somewhere else; and in the layouts where the server names a host the owner's browser cannot use (another
// container, another port) a link built on that host went nowhere. Oracle: the anchors in the rendered page, fed by
// the address the reference server's own writer produces in each layout (the table is shared with
// reference-implementation/test/consent-link-layouts.test.ts, which derives each base from the server's resolvers).

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../developer-mode-gate.tsx", import.meta.url).href, {
  namedExports: { DeveloperModeGate: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../lib/owner-account-scope.ts", import.meta.url).href, {
  namedExports: { readDashboardOwnerAccountScope: async () => ({ preferencesScope: "person-1" }) },
});
mock.module(new URL("../../lib/owner-token.ts", import.meta.url).href, {
  namedExports: { referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init), getOwnerLoginPath: () => "/login", readDashboardOwnerSession: async () => true },
});
const noop = async () => undefined;
mock.module(new URL("./actions.ts", import.meta.url).href, {
  namedExports: {
    approveGrantRequestAction: noop,
    denyGrantRequestAction: noop,
    registerGrantRequestClientAction: noop,
    saveGrantRequestDraftAction: noop,
    stageGrantRequestAction: noop,
  },
});

let stagedReview: { changed: boolean; revision: string } | Error = { changed: false, revision: "revision-shown" };
mock.module(new URL("../../lib/operator-approvals.ts", import.meta.url).href, {
  namedExports: {
    REQUEST_CHANGED_MESSAGE: "The request changed since you reviewed it. Reload it before deciding.",
    approveConsentRequest: async () => ({}),
    denyConsentRequest: async () => ({}),
    getConsentReviewRevision: async () => "revision-broader",
    getStagedConsentReviewRevision: async () => {
      if (stagedReview instanceof Error) throw stagedReview;
      return stagedReview;
    },
  },
});

const REQUEST = "urn:pdpp:pending-consent:abc";
const LINK = `/consent?request_uri=${encodeURIComponent(REQUEST)}`;
let authorizationUrl: unknown = null;
before(async () => {
  // Loaded before it is mocked, so the page gets the real default draft.
  const real = await import("../../lib/operator-grant-request.ts");
  mock.module(new URL("../../lib/operator-grant-request.ts", import.meta.url).href, {
    namedExports: {
      buildGrantRequestExamples: async () => null,
      createDefaultGrantRequestDraft: real.createDefaultGrantRequestDraft,
      getGrantRequestWorkspace: () => ({
        createdAt: "2026-12-01T00:00:00Z",
        draft: real.createDefaultGrantRequestDraft(),
        lastError: null,
        registeredClient: null,
        stagedRequest: { authorization_url: authorizationUrl, request_id: "r1", request_uri: REQUEST },
        updatedAt: "2026-12-01T00:00:00Z",
        workspaceId: "w1",
      }),
      loadConnectionPinOptions: async () => ({ options: [] }),
    },
  });
});

async function render(url: unknown) {
  authorizationUrl = url;
  const { default: Page } = await import("./page.tsx");
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ workspace: "w1" }) }));
}

const anchors = (html: string) => [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/g)].map((match) => match[0]);
const outsideAnchors = (html: string) => html.replace(/<a\b[^>]*>[\s\S]*?<\/a>/g, "");
const consentAnchors = (html: string) => anchors(html).filter((anchor) => anchor.includes("/consent"));

test("in every layout the address the server really writes becomes the console's own consent link", async () => {
  for (const layout of LAYOUTS) {
    const offered = buildPendingConsentAuthorizationUrl(REQUEST, { baseUrl: layout.base });
    const html = await render(offered);
    const found = consentAnchors(html);
    assert.equal(found.length, 1, `${layout.name}: one consent link`);
    assert.ok(found[0]?.includes(`href="${LINK}"`), `${layout.name}: ${found[0]}`);
    // The host the server named is not in the page, so a host the browser cannot reach cannot be clicked.
    assert.ok(!html.includes(new URL(offered).host), `${layout.name}: the named host is on the page`);
  }
});

test("an authorization address that is not http or https is shown as text, never as a link", async () => {
  const bad: [string, string][] = [
    ["javascript:alert(1)", "alert(1)"],
    ["JaVaScRiPt:alert(2)", "alert(2)"],
    ["data:text/html,<b>x</b>", "data:text/html"],
    ["/relative/path", "/relative/path"],
  ];
  for (const [url, marker] of bad) {
    const html = await render(url);
    // No anchor holds the value anywhere (its address or its text), whatever it was rewritten to.
    assert.ok(anchors(html).every((anchor) => !anchor.includes(marker)), `${url} is in an anchor`);
    // It is still shown to the owner, as plain text outside any anchor.
    assert.ok(outsideAnchors(html).includes(marker.replace("<b>x</b>", "")), `${url} is not shown`);
  }
});

test("an http or https address that is not exactly the consent page for the staged request is text, never a link", async () => {
  const real = buildPendingConsentAuthorizationUrl(REQUEST, { baseUrl: "https://vault.example.com" });
  const offered: [string, string][] = [
    [`${real}&request_uri=urn%3Apdpp%3Apending-consent%3Aevil`, "pending-consent%3Aevil"],
    [`${real}&next=https%3A%2F%2Fevil.example.test`, "evil.example.test"],
    [`${real}#fragment`, "#fragment"],
    [`https://user:pw@vault.example.com/consent?request_uri=${encodeURIComponent(REQUEST)}`, "user:pw"],
    [`https://vault.example.com/authorize?request_uri=${encodeURIComponent(REQUEST)}`, "/authorize"],
    [`https://vault.example.com/consent?request_uri=${encodeURIComponent("urn:pdpp:pending-consent:other")}`, "pending-consent%3Aother"],
    ["https://as.example/authorize?x=1", "/authorize?x=1"],
  ];
  for (const [url, marker] of offered) {
    const html = await render(url);
    assert.deepEqual(consentAnchors(html), [], `${url} is linked`);
    assert.ok(anchors(html).every((anchor) => !anchor.includes(marker)), `${url} is in an anchor`);
    // The owner still sees what was offered, as text.
    assert.ok(outsideAnchors(html).includes(marker), `${url} is not shown`);
  }
});

test("with no address offered there is no link", async () => {
  assert.deepEqual(consentAnchors(await render(null)), []);
});

test("a request re-staged after staging is refused with the changed-request message and no Allow", async () => {
  stagedReview = { changed: true, revision: "" };
  const html = await render(`https://vault.example.com/consent?request_uri=${encodeURIComponent(REQUEST)}`);
  assert.match(html, /The request changed since you reviewed it\. Reload it before deciding\./);
  assert.ok(!html.includes("POST /consent/approve"), "Allow is not offered for the unseen revision");
  assert.ok(!html.includes("revision-broader"), "the unseen revision is not bound into the page");
  stagedReview = { changed: false, revision: "revision-shown" };
});

test("an unreadable review hides Allow and says the request could not be read", async () => {
  stagedReview = new Error("review unavailable");
  const html = await render(`https://vault.example.com/consent?request_uri=${encodeURIComponent(REQUEST)}`);
  assert.match(html, /The request could not be read, so it cannot be approved here\./);
  assert.ok(!html.includes("POST /consent/approve"), "Allow is not offered without a readable review");
  stagedReview = { changed: false, revision: "revision-shown" };
});

test("a review matching the staged snapshot offers Allow bound to its revision", async () => {
  stagedReview = { changed: false, revision: "revision-shown" };
  const html = await render(`https://vault.example.com/consent?request_uri=${encodeURIComponent(REQUEST)}`);
  assert.ok(html.includes("POST /consent/approve"), "Allow is offered");
  assert.match(html, /name="approval_review_revision"[^>]*value="revision-shown"/);
});
