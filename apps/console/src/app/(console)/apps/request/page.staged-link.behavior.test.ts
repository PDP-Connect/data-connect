// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { before, mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Risk: the staged request's authorization address came back from the server and was validated, then rendered
// as it was sent, so a second `request_uri`, an extra query field or a fragment on it reached the owner's click.
// Oracle: the anchors in the rendered page. The link is built from the server's own origin and the staged
// request, and the address that was sent is never shown.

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
const CANONICAL = `https://as.example.test/consent?request_uri=${encodeURIComponent(REQUEST)}`;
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
const consentAnchors = (html: string) => anchors(html).filter((anchor) => anchor.includes("/consent"));

test("whatever address was offered, the page links only the one built from its own server and the staged request", async () => {
  const offered = [
    CANONICAL,
    `${CANONICAL}&request_uri=urn%3Apdpp%3Apending-consent%3Aevil`,
    `${CANONICAL}&next=https%3A%2F%2Fevil.example.test`,
    `${CANONICAL}#fragment`,
    `https://user:pw@as.example.test/consent?request_uri=${encodeURIComponent(REQUEST)}`,
    `https://evil.example.test/consent?request_uri=${encodeURIComponent(REQUEST)}`,
    "javascript:alert(1)",
    "/relative/path",
  ];
  for (const url of offered) {
    const html = await render(url);
    const found = consentAnchors(html);
    assert.equal(found.length, 1, `${url}: one consent link`);
    assert.ok(found[0]?.includes(`href="${CANONICAL.replaceAll("&", "&amp;")}"`), `${url}: the link is the built one: ${found[0]}`);
    // Nothing the server sent is shown, in a link or as text.
    for (const marker of ["evil", "fragment", "user:pw", "alert(1)", "/relative/path", "next="]) {
      assert.ok(!html.includes(marker), `${url}: "${marker}" appears on the page`);
    }
  }
});

test("with no origin to build on, or no offered address, there is no link and nothing offered is shown", async () => {
  const noOrigin = await render(CANONICAL, null);
  assert.deepEqual(consentAnchors(noOrigin), []);
  assert.ok(!noOrigin.includes("/consent?request_uri"));
  const plainHttp = await render(CANONICAL, "http://as.example.test");
  assert.deepEqual(consentAnchors(plainHttp), []);
  const none = await render(null);
  assert.deepEqual(consentAnchors(none), []);
});
