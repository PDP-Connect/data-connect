// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { before, mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Risk: the staged request's authorization address was rendered as a link whatever it was. A `javascript:` address
// ran on click; a well-formed https address with a second `request_uri`, an extra query field, a fragment, sign-in
// details or another host sent the owner somewhere else. Oracle: the anchors in the rendered page. Only this
// server's own consent page for the staged request is a link; any other address is shown as text, never linked.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../developer-mode-gate.tsx", import.meta.url).href, {
  namedExports: { DeveloperModeGate: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
let serverOrigin: string | null = "https://as.example.test";
mock.module(new URL("../../lib/owner-token.ts", import.meta.url).href, {
  namedExports: {
    getOwnerLoginPath: () => "/login",
    getReferencePublicOrigin: async () => {
      if (serverOrigin === null) {
        throw new Error("no origin");
      }
      return serverOrigin;
    },
  },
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

const REQUEST = "urn:pdpp:pending-consent:abc";
const consentUrl = (origin: string) => `${origin}/consent?request_uri=${encodeURIComponent(REQUEST)}`;
const CANONICAL = consentUrl("https://as.example.test");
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

async function render(url: unknown, origin: string | null = "https://as.example.test") {
  authorizationUrl = url;
  serverOrigin = origin;
  const { default: Page } = await import("./page.tsx");
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ workspace: "w1" }) }));
}

const anchors = (html: string) => [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/g)].map((match) => match[0]);
const outsideAnchors = (html: string) => html.replace(/<a\b[^>]*>[\s\S]*?<\/a>/g, "");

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

test("this server's own consent page for the staged request is a link, on https and on this computer's http", async () => {
  assert.match(await render(CANONICAL), /<a [^>]*href="https:\/\/as\.example\.test\/consent\?request_uri=urn%3Apdpp%3Apending-consent%3Aabc"/);
  const local = consentUrl("http://localhost:7662");
  assert.match(await render(local, "http://localhost:7662"), /<a [^>]*href="http:\/\/localhost:7662\/consent\?request_uri=/);
});

test("an http or https address that is not exactly that consent page is shown as text, never as a link", async () => {
  const offered: [string, string][] = [
    [`${CANONICAL}&request_uri=urn%3Apdpp%3Apending-consent%3Aevil`, "pending-consent%3Aevil"],
    [`${CANONICAL}&next=https%3A%2F%2Fevil.example.test`, "evil.example.test"],
    [`${CANONICAL}#fragment`, "#fragment"],
    [`https://user:pw@as.example.test/consent?request_uri=${encodeURIComponent(REQUEST)}`, "user:pw"],
    [`https://evil.example.test/consent?request_uri=${encodeURIComponent(REQUEST)}`, "evil.example.test"],
    [`https://as.example.test/authorize?request_uri=${encodeURIComponent(REQUEST)}`, "/authorize"],
    ["https://as.example/authorize?x=1", "/authorize?x=1"],
  ];
  for (const [url, marker] of offered) {
    const html = await render(url);
    assert.ok(anchors(html).every((anchor) => !anchor.includes(marker) && !anchor.includes("/consent")), `${url} is linked`);
    // The owner still sees what was offered, as text.
    assert.ok(outsideAnchors(html).includes(marker), `${url} is not shown`);
  }
});

test("with no usable origin to compare with, or no address offered, there is no link", async () => {
  for (const origin of [null, "http://as.example.test", "not a url"]) {
    const html = await render(CANONICAL, origin);
    assert.deepEqual(anchors(html).filter((anchor) => anchor.includes("/consent")), [], `origin ${origin}`);
  }
  const none = await render(null);
  assert.deepEqual(anchors(none).filter((anchor) => anchor.includes("/consent")), []);
});
