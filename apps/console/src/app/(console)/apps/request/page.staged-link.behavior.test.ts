// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { before, mock, test } from "node:test";
import { JSDOM } from "jsdom";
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
// Distinct action identities: the decision test below walks the element
// tree and ties each summary to the exact formAction function it submits
// to. A shared noop would make Allow and Don't allow indistinguishable,
// and a swapped formAction in page.tsx would go unnoticed.
const approveAction = async () => undefined;
const denyAction = async () => undefined;
mock.module(new URL("./actions.ts", import.meta.url).href, {
  namedExports: {
    approveGrantRequestAction: approveAction,
    denyGrantRequestAction: denyAction,
    registerGrantRequestClientAction: noop,
    saveGrantRequestDraftAction: noop,
    stageGrantRequestAction: noop,
  },
});

let stagedReview: string | Error = "revision-shown";
mock.module(new URL("../../lib/operator-approvals.ts", import.meta.url).href, {
  namedExports: {
    REQUEST_CHANGED_MESSAGE: "The request changed since you reviewed it. Reload it before deciding.",
    approveConsentRequest: async () => ({}),
    denyConsentRequest: async () => ({}),
    getConsentReviewRevision: async () => {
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


// Map each <details> summary to the formAction function inside it, by
// walking the element tree and invoking plain function components.
// Components that need a renderer (hooks) are leaves: their props still
// carry the formAction they were handed.
function decisionFormActions(tree: unknown): Map<string, unknown> {
  const bySummary = new Map<string, unknown>();
  const textOf = (node: unknown): string => {
    if (typeof node === "string") return node;
    if (Array.isArray(node)) return node.map(textOf).join("");
    if (node && typeof node === "object" && "props" in node) {
      return textOf((node as { props: { children?: unknown } }).props.children);
    }
    return "";
  };
  const walk = (node: unknown, summary: string | null): void => {
    if (Array.isArray(node)) { for (const child of node) walk(child, summary); return; }
    if (!node || typeof node !== "object" || !("props" in node)) return;
    const element = node as { type: unknown; props: Record<string, unknown> };
    if (element.type === "details") {
      const children = element.props.children;
      const summaryChild = (Array.isArray(children) ? children : [children])
        .find((child) => child && typeof child === "object" && (child as { type?: unknown }).type === "summary");
      walk(children, summaryChild ? textOf(summaryChild).trim() : summary);
      return;
    }
    if (typeof element.type === "function") {
      try {
        walk((element.type as (props: Record<string, unknown>) => unknown)(element.props), summary);
        return;
      } catch {
        // Needs a renderer (hooks/context): fall through and record its props.
      }
    }
    if (summary && typeof element.props.formAction === "function") {
      bySummary.set(summary, element.props.formAction);
    }
    walk(element.props.children, summary);
  };
  walk(tree, null);
  return bySummary;
}

function assertDisclosure(disclosure: Element) {
  const control = disclosure.firstElementChild;
  assert.equal(control?.localName, "summary");
  assert.ok(control?.textContent?.trim());
  assert.equal(control?.hasAttribute("hidden"), false);
  assert.notEqual(control?.getAttribute("aria-hidden"), "true");
  assert.notEqual(control?.getAttribute("tabindex"), "-1");
  assert.equal(disclosure.querySelectorAll("script").length, 0);
  for (const element of [disclosure, ...disclosure.querySelectorAll("*")]) {
    for (const attribute of Array.from(element.attributes)) {
      assert.ok(!/^on/i.test(attribute.name), `${attribute.name} handler in disclosure`);
    }
  }
  assert.ok([...disclosure.children].slice(1).some((child) => child.textContent?.trim()));
}

test("staged request disclosures use native keyboard-operable controls without scripts", async () => {
  authorizationUrl = buildPendingConsentAuthorizationUrl(REQUEST, { baseUrl: "https://vault.example.com" });
  const { default: Page } = await import("./page.tsx");
  const tree = await Page({ searchParams: Promise.resolve({ workspace: "w1" }) });
  const html = renderToStaticMarkup(tree);
  const dom = new JSDOM(html);
  try {
    const disclosures = [...dom.window.document.querySelectorAll("details")];
    assert.ok(disclosures.length >= 2);
    for (const disclosure of disclosures) assertDisclosure(disclosure);
    const decisions = disclosures.filter((disclosure) => disclosure.querySelector('input[name="expected_request_uri"]'));
    assert.equal(decisions.length, 2);
    const bySummary = (summary: string) => decisions.find((d) => d.firstElementChild?.textContent?.trim() === summary);
    const allow = bySummary("Allow");
    const deny = bySummary("Don’t allow");
    assert.ok(allow, "Allow decision form");
    assert.ok(deny, "Don’t allow decision form");
    const formActions = decisionFormActions(tree);
    for (const [decision, postPath, summary, action] of [[allow, "POST /consent/approve", "Allow", approveAction], [deny, "POST /consent/deny", "Don’t allow", denyAction]] as const) {
      assert.equal(decision.querySelector('input[name="workspace_id"]')?.getAttribute("value"), "w1");
      assert.equal(decision.querySelector('input[name="decision_confirmation"]')?.getAttribute("value"), "yes");
      assert.equal(decision.querySelector('input[name="expected_request_uri"]')?.getAttribute("value"), REQUEST);
      assert.equal(decision.querySelector('input[name="decision"]'), null);
      assert.ok(decision.querySelector("button")?.textContent?.includes(postPath), postPath);
      assert.equal(formActions.get(summary), action, `${summary} form submits to its own action`);
    }
    const confirm = allow.querySelector('input[name="confirm_reviewed_decision"]');
    assert.equal(confirm?.getAttribute("type"), "checkbox");
    assert.equal(confirm?.getAttribute("value"), "1");
    assert.equal(confirm?.hasAttribute("required"), true);
    assert.equal(deny.querySelector('input[name="confirm_reviewed_decision"]'), null);
  } finally { dom.window.close(); }
});

test("the console batch review hands off exactly the reviewed approval ID without scripts", async () => {
  const { ApprovalReview } = await import("../approvals/[approvalId]/approval-review.tsx");
  const approvalId = "apr_staged_batch";
  const noop = async () => undefined;
  const html = renderToStaticMarkup(React.createElement(ApprovalReview, {
    approveAction: noop,
    denyAction: noop,
    confirm: false,
    person: { language: "en-US", zone: 0 },
    detail: {
      approval_id: approvalId,
      object: "approval_review",
      kind: "consent",
      batch: true,
      request_uri: REQUEST,
      approval_review_revision: "reference.batch-approval-review.v1:sha256:fixture",
      approval_review: {
        version: "reference.batch-approval-review.v1",
        access_mode: null,
        approved_source_indexes: [0],
        client: { client_id: "staged-app", client_display: { name: "Staged app" }, registration_mode: "pre_registered_public" },
        expires_at: "2026-12-01T00:05:00.000Z",
        parent_package_id: "staged-package",
        source_narrowing: { "0": { streams: ["messages"] } },
        sources: [{
          index: 0, access_mode: "continuous", client_claims: null,
          purpose_code: "https://pdpp.dev/purpose/personalization", purpose_description: "Read the approved source.",
          resolved_streams: [{ fields: ["id"], instance_ids: ["fixture-mail"], name: "messages" }],
          retention: { max_duration: "P30D" }, selection_preset: "mail",
          source: { id: "gmail", kind: "connector" },
          source_declaration: { digest: "sha256:fixture", version: "reference.source-declaration.v1" },
        }],
        subject: { id: "owner_local" },
      },
    },
    now: Date.parse("2026-12-01T00:00:00.000Z"),
  }));
  const dom = new JSDOM(html);
  try {
    const anchor = [...dom.window.document.querySelectorAll("a")].find((link) => link.textContent?.trim() === "Review what to share");
    assert.ok(anchor);
    assert.equal(anchor.getAttribute("href"), `/consent?approval_id=${approvalId}`);
    const href = new URL(anchor.getAttribute("href") ?? "", "https://console.example.test");
    assert.equal(href.pathname, "/consent");
    assert.deepEqual([...href.searchParams], [["approval_id", approvalId]]);
    // The hand-off page links to the review; any disclosure it does show must still be well formed.
    for (const disclosure of dom.window.document.querySelectorAll("details")) assertDisclosure(disclosure);
  } finally { dom.window.close(); }
});

test("with no address offered there is no link", async () => {
  assert.deepEqual(consentAnchors(await render(null)), []);
});

test("an unreadable review hides Allow and says the request could not be read", async () => {
  stagedReview = new Error("review unavailable");
  const html = await render(`https://vault.example.com/consent?request_uri=${encodeURIComponent(REQUEST)}`);
  assert.match(html, /The request could not be read, so it cannot be approved here\./);
  assert.ok(!html.includes("POST /consent/approve"), "Allow is not offered without a readable review");
  stagedReview = "revision-shown";
});

test("a readable review offers Allow bound to the revision fetched for this page", async () => {
  stagedReview = "revision-shown";
  const html = await render(`https://vault.example.com/consent?request_uri=${encodeURIComponent(REQUEST)}`);
  assert.ok(html.includes("POST /consent/approve"), "Allow is offered");
  assert.match(html, /name="approval_review_revision"[^>]*value="revision-shown"/);
});
