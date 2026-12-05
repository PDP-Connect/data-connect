// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { before, mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Risk: the staged request's authorization address was rendered as a link
// whatever its scheme, so a `javascript:` address ran on click. Oracle: the
// anchors in the rendered page.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../developer-mode-gate.tsx", import.meta.url).href, {
  namedExports: { DeveloperModeGate: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../lib/owner-token.ts", import.meta.url).href, {
  namedExports: { getOwnerLoginPath: () => "/login" },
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
        stagedRequest: { authorization_url: authorizationUrl, request_id: "r1", request_uri: "urn:x" },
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
    const anchors = [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/g)].map((match) => match[0]);
    assert.ok(anchors.every((anchor) => !anchor.includes(marker)), `${url} is in an anchor`);
    // It is still shown to the owner, as plain text outside any anchor.
    assert.ok(html.replace(/<a\b[^>]*>[\s\S]*?<\/a>/g, "").includes(marker.replace("<b>x</b>", "")), `${url} is not shown`);
  }
});

test("an http or https authorization address is still a link", async () => {
  assert.match(await render("https://as.example/authorize?x=1"), /<a [^>]*href="https:\/\/as\.example\/authorize\?x=1"/);
  assert.match(await render("http://localhost:7662/authorize"), /<a [^>]*href="http:\/\/localhost:7662\/authorize"/);
});
