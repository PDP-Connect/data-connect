// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { OwnerSessionInventory } from "./owner-sessions-data.ts";

// Settings' "Signed-in devices" row counts signed-in devices (one per signed-in browser or app), in the words the page behind it uses.
const inventory: OwnerSessionInventory = { enabled: true, isAdmin: false, bearers: [], sessions: [] };
const session = (id: string, current: boolean, label = "Chrome on Linux") => ({ id, label, current, createdAt: 1, lastSeenAt: 2, ipAddress: null });
const unused = async () => { throw Error("not used on this page"); };
mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", { namedExports: { useRouter: () => ({ refresh() {} }), usePathname: () => "/settings", useSearchParams: () => new URLSearchParams() } });
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => createElement("main", null, children) } });
mock.module(new URL("../lib/owner-credential-client.ts", import.meta.url).href, { namedExports: { hasValidDesktopWindowProofCookie: async () => false } });
mock.module(new URL("../history/server-day.ts", import.meta.url).href, { namedExports: { readPersonLanguage: async () => "en-US" } });
mock.module(new URL("./settings-summary-data.ts", import.meta.url).href, { namedExports: { loadSettingsSummary: async () => ({ tokens: 0, collectors: 0, webhooks: 0, updates: 0, publicAddress: null }) } });
mock.module(new URL("./owner-password-data.ts", import.meta.url).href, { namedExports: {
  loadOwnerPasswordSet: async () => true,
  loadOwnerPasswordSource: async () => "app",
  loadOwnerPasswordState: async () => ({ source: "app", isAdmin: false, severalPeople: false }),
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
    assert.ok(row, "Settings links to My sign-in");
    assert.equal(row.textContent, "My sign-inPassword set");
    const devices = container.querySelector('a[href="/settings/password-and-sign-in#signed-in-devices"]');
    assert.ok(devices, "Settings links to Signed-in devices");
    assert.doesNotMatch(container.textContent ?? "", /Tell us how it went/);
    return devices.textContent ?? "";
  } finally { await act(async () => root.unmount()); dom.window.close(); }
}

test("Settings says how many devices are signed in: one, many, none", async () => {
  assert.match(await settingsRow([session("a", true)]), /1 signed-in device$/);
  assert.match(await settingsRow([session("a", true), session("b", false), session("c", false)]), /3 signed-in devices$/);
  assert.match(await settingsRow([]), /No signed-in devices$/);
});

test("two browsers on one computer are two signed-in devices: each browser or app counts as one", async () => {
  const row = await settingsRow([session("a", true, "Chrome on Linux"), session("b", false, "Firefox on Linux")]);
  assert.match(row, /2 signed-in devices$/);
  assert.doesNotMatch(row, /sign-ins? active/);
});
