// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { OwnerSessionInventory } from "./owner-sessions-data.ts";

// Settings' "Password and sign-in" row counts signed-in devices, in the same words the page behind it uses.
const inventory: OwnerSessionInventory = { enabled: true, isAdmin: false, bearers: [], sessions: [] };
const session = (id: string, current: boolean) => ({ id, label: "Chrome on Linux", current, createdAt: 1, lastSeenAt: 2, ipAddress: null });
const unused = async () => { throw Error("not used on this page"); };
mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", { namedExports: { useRouter: () => ({ refresh() {} }), usePathname: () => "/settings", useSearchParams: () => new URLSearchParams() } });
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => createElement("main", null, children) } });
mock.module(new URL("../lib/owner-credential-client.ts", import.meta.url).href, { namedExports: { hasValidLocalOwnerCredentialRevealProofCookie: async () => false } });
mock.module(new URL("./settings-summary-data.ts", import.meta.url).href, { namedExports: { loadSettingsSummary: async () => ({ tokens: 0, collectors: 0, webhooks: 0, updates: 0, publicAddress: null }) } });
mock.module(new URL("./owner-password-data.ts", import.meta.url).href, { namedExports: {
  loadOwnerPasswordSet: async () => true,
  loadOwnerPasswordSource: async () => "app",
  loadOwnerPasswordState: async () => ({ source: "app", isAdmin: false, credentialRevealPeopleAllowed: true }),
} });
mock.module(new URL("./owner-sessions-data.ts", import.meta.url).href, { namedExports: { loadOwnerSessionInventory: async () => inventory } });
mock.module(new URL("./desktop-pairing-actions.ts", import.meta.url).href, { namedExports: { createDesktopPairingAction: unused } });
mock.module(new URL("./reachability-client.ts", import.meta.url).href, { namedExports: { requestReachability: unused } });

async function settingsRow(sessions: OwnerSessionInventory["sessions"]): Promise<string> {
  inventory.sessions = sessions;
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/settings" });
  Object.assign(globalThis, { React, window: dom.window, self: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement });
  const container = dom.window.document.querySelector("#root"); assert.ok(container);
  const root = createRoot(container);
  try {
    const { default: SettingsPage } = await import("./page.tsx");
    await act(async () => root.render(await SettingsPage({})));
    const row = container.querySelector('a[href="/settings/password-and-sign-in"]');
    assert.ok(row, "Settings links to Password and sign-in");
    return row.textContent ?? "";
  } finally { await act(async () => root.unmount()); dom.window.close(); }
}

test("Settings says how many devices are signed in: one, many, none", async () => {
  assert.match(await settingsRow([session("a", true)]), /Password set · 1 device signed in$/);
  assert.match(await settingsRow([session("a", true), session("b", false), session("c", false)]), /Password set · 3 devices signed in$/);
  assert.match(await settingsRow([]), /Password set · No devices signed in$/);
});
