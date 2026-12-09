// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

// Password and sign-in: a "Password" group only when there is something to press, and the current
// device's line reads as one phrase.
const live = async () => { throw Error("Practice called a live loader or action"); };
mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", { namedExports: { useRouter: () => ({ refresh() {} }), usePathname: () => "/settings", useSearchParams: () => new URLSearchParams() } });
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => createElement("main", null, children) } });
mock.module(new URL("../lib/owner-credential-client.ts", import.meta.url).href, { namedExports: { hasValidLocalOwnerCredentialRevealProofCookie: live } });
mock.module(new URL("./owner-password-data.ts", import.meta.url).href, { namedExports: { loadOwnerPasswordSet: live, loadOwnerPasswordSource: live, loadOwnerPasswordState: live } });
mock.module(new URL("./owner-sessions-data.ts", import.meta.url).href, { namedExports: { loadOwnerSessionInventory: live } });
mock.module(new URL("./owner-password-first-setup-actions.ts", import.meta.url).href, { namedExports: { canOpenOwnerPasswordWindowAction: live, requestOwnerPasswordWindowAction: live } });
mock.module(new URL("./owner-password-actions.ts", import.meta.url).href, { namedExports: { changeOwnerPasswordAction: live, requestDesktopOwnerPasswordChangeAction: live } });
mock.module(new URL("./owner-credential-actions.ts", import.meta.url).href, { namedExports: { revealOwnerCredentialAction: live } });
mock.module(new URL("./owner-sessions-actions.ts", import.meta.url).href, { namedExports: { revokeAllOwnerSessionsAction: live, revokeOtherOwnerSessionsAction: live, revokeOwnerSessionAction: live } });

async function passwordPage(demo: string) {
  const dom = new JSDOM('<div id="root"></div>', { url: `http://localhost/settings/password-and-sign-in?demo=${demo}` });
  Object.assign(globalThis, { React, window: dom.window, self: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement });
  const container = dom.window.document.querySelector("#root"); assert.ok(container);
  const root = createRoot(container);
  try {
    const { default: Page } = await import("./password-and-sign-in/page.tsx");
    await act(async () => root.render(await Page({ searchParams: Promise.resolve({ demo }) })));
    await act(async () => {});
    const group = container.querySelector("#owner-password");
    assert.ok(group, "keeps the #owner-password anchor");
    return {
      heading: group.querySelector("h2")?.textContent ?? null,
      buttons: [...group.querySelectorAll("button")].map((button) => button.textContent),
      text: group.textContent ?? "",
      current: [...container.querySelectorAll("p")].map((p) => p.textContent ?? "").filter((line) => /This browser|This app/.test(line)),
    };
  } finally { await act(async () => root.unmount()); dom.window.close(); }
}

test("a password set where DataConnect was installed is a sentence, not a Password group", async () => {
  const page = await passwordPage("server");
  assert.equal(page.heading, null);
  assert.deepEqual(page.buttons, []);
  assert.match(page.text, /This password is set where DataConnect was installed\./);
});

test("the desktop's password seen from another device is a sentence, not a Password group", async () => {
  const page = await passwordPage("browser-desktop");
  assert.equal(page.heading, null);
  assert.deepEqual(page.buttons, []);
  assert.match(page.text, /in the DataConnect app on the computer that runs it\./);
});

test("on the desktop itself the Password group has its buttons", async () => {
  const page = await passwordPage("off");
  assert.equal(page.heading, "Password");
  assert.ok(page.buttons.length > 0, page.text);
});

test("the current device reads as one phrase: the device, a dot, This browser", async () => {
  const page = await passwordPage("sessions-two");
  assert.deepEqual(page.current, ["Chrome on Linux · This browser"]);
});
