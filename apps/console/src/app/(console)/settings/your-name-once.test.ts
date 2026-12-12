// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

// Risk: My sign-in printed "Your name" twice, as the heading of the group and again as the label of the textbox.
// Oracle: the page as drawn for a signed-in person, counting what a reader sees.
const live = async () => { throw Error("This page does not call that"); };
mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", { namedExports: { useRouter: () => ({ refresh() {} }), usePathname: () => "/settings", useSearchParams: () => new URLSearchParams() } });
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => createElement("main", null, children) } });
mock.module(new URL("../lib/owner-credential-client.ts", import.meta.url).href, { namedExports: { hasValidDesktopWindowProofCookie: async () => false } });
mock.module(new URL("./owner-password-data.ts", import.meta.url).href, { namedExports: { loadOwnerPasswordSet: live, loadOwnerPasswordSource: live, loadOwnerPasswordState: live } });
mock.module(new URL("./owner-sessions-data.ts", import.meta.url).href, { namedExports: { loadOwnerSessionInventory: async () => ({ enabled: false, isAdmin: true, sessions: [], bearers: [] }) } });
mock.module(new URL("./your-name-data.ts", import.meta.url).href, { namedExports: { loadYourName: async () => ({ name: "Maya Chen", nameSource: "typed", serviceName: null, serviceLabel: null }) } });
mock.module(new URL("./your-name-actions.ts", import.meta.url).href, { namedExports: { saveYourName: live, restoreServiceName: live } });
mock.module(new URL("./owner-password-first-setup-actions.ts", import.meta.url).href, { namedExports: { canOpenOwnerPasswordWindowAction: live, requestOwnerPasswordWindowAction: live } });
mock.module(new URL("./owner-password-actions.ts", import.meta.url).href, { namedExports: { changeOwnerPasswordAction: live, requestDesktopOwnerPasswordChangeAction: live } });
mock.module(new URL("./owner-sessions-actions.ts", import.meta.url).href, { namedExports: { revokeAllOwnerSessionsAction: live, revokeOtherOwnerSessionsAction: live, revokeOwnerSessionAction: live } });

test("My sign-in prints \"Your name\" once, as the label of the textbox that holds the name", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/settings/password-and-sign-in" });
  Object.assign(globalThis, { React, window: dom.window, self: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement });
  const container = dom.window.document.querySelector("#root"); assert.ok(container);
  const root = createRoot(container);
  try {
    const { default: Page } = await import("./password-and-sign-in/page.tsx");
    await act(async () => root.render(await Page({})));
    await act(async () => {});
    assert.equal((container.textContent ?? "").split("Your name").length - 1, 1, container.textContent ?? "");
    const label = [...container.querySelectorAll("label")].find((candidate) => candidate.textContent === "Your name");
    const textbox = container.querySelector<HTMLInputElement>(`[id="${label?.getAttribute("for") ?? ""}"]`);
    assert.equal(textbox?.value, "Maya Chen");
    assert.ok(container.querySelector("#your-name"), "keeps the #your-name anchor");
    assert.equal(container.querySelector("#your-name .rr-g-group__label"), null, "no heading over the textbox");
    // Heard once as well as seen once: the form has no name of its own that repeats the label (sweep row 14).
    assert.equal(container.querySelectorAll('[aria-label="Your name"], [aria-labelledby]').length, 0, "no second name for the same box");
  } finally { await act(async () => root.unmount()); dom.window.close(); }
});
