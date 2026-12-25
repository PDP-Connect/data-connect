// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

// Risk: the Grant packages list is an operator tool, but it was open to everyone and linked from the technical
// page. The request tool next to it is behind Developer mode. Oracle: the page as drawn with the switch off and
// on, and the link that leads to it.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../history/server-day.ts", import.meta.url).href, {
  namedExports: { readPersonLanguage: async () => "en-US" },
});
mock.module(new URL("../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    listGrantPackages: async () => ({
      data: [{ package_id: "pkg_one", status: "active", created_at: "2026-12-01T10:00:00.000Z", member_count: 2, client_id: null, subject_id: "subject_1" }],
    }),
  },
});

test("with Developer mode off the Grant packages page says it is for developers and lists no package", async () => {
  const { default: Page } = await import("./page.tsx");
  const html = renderToStaticMarkup(await Page());
  assert.match(html, /This page is for developers/);
  assert.match(html, /href="\/settings#early-feature-development-sources"/);
  assert.doesNotMatch(html, /pkg_one/);
  assert.doesNotMatch(html, /Packages \(/);
});

test("with Developer mode on the page lists the packages, and the link to it appears only then", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/apps/grant-packages" });
  Object.assign(globalThis, { window: dom.window, self: dom.window, document: dom.window.document, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true });
  const { DeveloperModeAccessTools } = await import("../developer-mode-gate.tsx");
  const { EarlyFeaturesProvider } = await import("../../lib/early-features-context.tsx");
  const { default: Page } = await import("./page.tsx");
  const container = dom.window.document.querySelector("#root")!;
  const root = createRoot(container);
  try {
    const draw = async (developmentSources: boolean) => {
      await act(async () => root.render(
        <EarlyFeaturesProvider flags={{ chat: false, developmentSources, deviceSources: false, claudeDesktop: false }}>
          <DeveloperModeAccessTools />
          {await Page()}
        </EarlyFeaturesProvider>,
      ));
      return { tools: container.querySelector('nav[aria-label="Developer tools"]'), link: container.querySelector('nav a[href="/apps/grant-packages"]'), text: container.textContent ?? "" };
    };
    let drawn = await draw(false);
    assert.equal(drawn.tools, null, "no tools or separating rule while the switch is off");
    assert.doesNotMatch(drawn.text, /pkg_one/);
    drawn = await draw(true);
    assert.equal(drawn.link?.textContent, "Packages");
    assert.ok(drawn.tools?.querySelector('a[href="/apps/request"]'));
    assert.match(drawn.text, /Packages \(1\)/);
    assert.match(drawn.text, /pkg_one/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});
