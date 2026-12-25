// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { buildSettingsPractice } from "./settings-practice.ts";
const calls: string[] = [];
mock.module("next/navigation", { namedExports: { usePathname: () => "/settings", useSearchParams: () => new URLSearchParams(), useRouter: () => ({ refresh() {} }) } });
mock.module(new URL("./owner-sessions-actions.ts", import.meta.url).href, { namedExports: {
  revokeAllOwnerSessionsAction: async () => { calls.push("all"); return { ok: true }; },
  revokeOtherOwnerSessionsAction: async () => { calls.push("others"); return { ok: true }; },
  revokeOwnerSessionAction: async (id: string) => { calls.push(id); return { ok: true }; },
} });
test('five sign-ins initially, Show all reveals thirteen, confirmation gates every sign-out call', async () => {
  calls.length = 0;
  const dom = new JSDOM('<div id="root"></div>');
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement });
  const { SignedInSessions } = await import("./signed-in-sessions.tsx");
  const container = dom.window.document.querySelector('#root'); assert.ok(container);
  const root = createRoot(container);
  const practice = buildSettingsPractice('sessions-thirteen'); assert.ok(practice);
  const sessions = practice.inventory.sessions;
  const press = async (label: string) => { const button = [...container.querySelectorAll('button')].find(row => row.textContent === label); assert.ok(button); await act(async () => button.click()); };
  try {
    await act(async () => root.render(createElement(SignedInSessions, { sessions })));
    assert.equal(container.textContent?.match(/Chrome on Linux/g)?.length, 5);
    assert.equal(container.querySelector('details'), null);
    assert.doesNotMatch(container.textContent ?? '', /192\.168\./);
    await press('Show all 13');
    assert.equal(container.textContent?.match(/Chrome on Linux/g)?.length, 13);
    for (const label of ['Sign out everywhere else', 'Sign out all devices', 'Sign out']) {
      const previous = calls.length;
      await press(label); assert.equal(calls.length, previous);
      assert.ok(container.querySelector('[role=alertdialog]'));
      await press('Confirm sign out'); assert.equal(calls.length, previous + 1);
    }
    assert.equal(calls[0], 'others'); assert.equal(calls[1], 'all');
    assert.equal(calls[2], sessions[0]?.id);
  } finally { await act(async () => root.unmount()); dom.window.close(); }
});
// Oracle: the event the account menu listens for, in order with the sign-out call. The answer to that read marks the browser.
test("the browser that signs other devices out reads its account again, and only when it stays signed in", async () => {
  const dom = new JSDOM('<div id="root"></div>');
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { SignedInSessions } = await import("./signed-in-sessions.tsx");
  const { OWNER_ACCOUNT_RECHECK_EVENT } = await import("../components/owner-account-recheck.ts");
  dom.window.addEventListener(OWNER_ACCOUNT_RECHECK_EVENT, () => calls.push("recheck"));
  const container = dom.window.document.querySelector("#root"); assert.ok(container);
  const root = createRoot(container);
  const session = (id: string, current: boolean) => ({ id, label: id, createdAt: 1, lastSeenAt: 1, ipAddress: null, current });
  const press = async (label: string) => { const button = [...container.querySelectorAll("button")].find(row => row.textContent === label); assert.ok(button, label); await act(async () => button.click()); };
  try {
    await act(async () => root.render(createElement(SignedInSessions, { sessions: [session("here", true), session("there", false)] })));
    for (const [label, expected] of [["Sign out everywhere else", ["others", "recheck"]], ["Sign out", ["there", "recheck"]], ["Sign out all devices", ["all"]]] as const) {
      calls.length = 0;
      await press(label); await press("Confirm sign out");
      assert.deepEqual(calls, expected, label);
    }
  } finally { await act(async () => root.unmount()); dom.window.close(); }
});
// Risk: Last seen was worded in the browser's own language while "signed in" on the same row used the page's language and zone,
// so one row could say "Nov 30" and "30 Nov". Oracle: the text of one row, read in a different language than the browser's.
test("Last seen and signed in on one row are worded in the page's language and the viewer's zone", async (t) => {
  const zone = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-08T20:00:00Z") });
  const dom = new JSDOM('<div id="root"></div>');
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { SignedInSessions } = await import("./signed-in-sessions.tsx");
  const { PersonDateProvider } = await import("../history/person-date-context.tsx");
  const container = dom.window.document.querySelector("#root"); assert.ok(container);
  const root = createRoot(container);
  const seconds = (iso: string) => Date.parse(iso) / 1000;
  const sessions = [{ id: "s1", label: "Chrome on Linux", createdAt: seconds("2026-11-29T03:00:00Z"), lastSeenAt: seconds("2026-11-30T03:00:00Z"), ipAddress: null, current: true }];
  try {
    for (const [language, expected] of [["en-US", "Last seen Nov\u00a029 · signed in Nov\u00a028"], ["en-GB", "Last seen 29\u00a0Nov · signed in 28\u00a0Nov"]] as const) {
      await act(async () => root.render(createElement(PersonDateProvider, { settings: { language, zone: 0 }, children: createElement(SignedInSessions, { sessions }) })));
      assert.match(container.textContent ?? "", new RegExp(expected), language);
    }
    // Recent: still a distance in the viewer's day.
    const recent = [{ ...sessions[0]!, lastSeenAt: seconds("2026-12-08T18:00:00Z") }];
    await act(async () => root.render(createElement(PersonDateProvider, { settings: { language: "en-US", zone: 0 }, children: createElement(SignedInSessions, { sessions: recent }) })));
    assert.match(container.textContent ?? "", /Last seen 2 hours ago · signed in Nov\u00a028/);
  } finally {
    await act(async () => root.unmount()); dom.window.close();
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  }
});
