// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { checkNotifications, NotificationsRow, type NotificationEnvironment } from "./notifications-row.tsx";

test("the initial check has a reload link separate from the Notifications link", (t) => {
  Object.assign(globalThis, { React });
  const dom = new JSDOM(renderToStaticMarkup(createElement(NotificationsRow)));
  t.after(() => dom.window.close());
  const links = Array.from(dom.window.document.querySelectorAll("a"));
  assert.ok(links.some(link => link.getAttribute("href") === "/notifications"));
  assert.equal(links.find(link => link.textContent === "Reload")?.getAttribute("href"), "");
});

for (const desktop of [false, true]) for (const state of ['unsupported','on','off','failed'] as const) test(`notification summary reads ${desktop ? 'this app' : 'this browser'}: ${state}`, async () => {
  const dom = new JSDOM('<div id="root"></div>');
  if (desktop) Object.assign(dom.window, { __PDPP_DESKTOP_WEBVIEW__: true });
  // The row is a next/link Link, which schedules prefetch through `self.requestIdleCallback` (as in schedule-row.test.ts).
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, self: dom.window, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(dom.window, 'isSecureContext', { value: true });
  const container = dom.window.document.querySelector('#root'); assert.ok(container);
  if (state !== 'unsupported') {
    Object.defineProperty(dom.window, 'Notification', { configurable: true, value: { permission: 'granted' } });
    Object.defineProperty(dom.window, 'PushManager', { configurable: true, value: {} });
    Object.assign(globalThis, { Notification: { permission: 'granted' } });
  }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { serviceWorker: { getRegistration: async () => { if (state === 'failed') throw Error('unavailable'); return { pushManager: { getSubscription: async () => state === 'on' ? {} : null } }; } } } });
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(NotificationsRow)));
    const place = desktop ? 'this app' : 'this browser';
    const expected = { unsupported: `Not available in ${place}`, on: `On for ${place}`, off: 'Off', failed: `Could not check ${place}` }[state];
    assert.ok(container.textContent?.includes(expected), `${container.textContent}`);
    if (desktop) assert.ok(!container.textContent?.includes('browser'), 'the app never says browser');
    assert.equal(container.querySelector('a')?.getAttribute('href'), '/notifications');
  } finally { await act(async () => root.unmount()); dom.window.close(); }
});

const usable = (over: Partial<NotificationEnvironment> = {}): NotificationEnvironment => ({ secure: true, supported: true, granted: () => true, subscribed: async () => true, ...over });

test("a check ends in each answer, and one that never settles ends in unknown", async () => {
  assert.equal(await checkNotifications(usable({ secure: false })), "insecure");
  assert.equal(await checkNotifications(usable({ supported: false })), "unavailable");
  assert.equal(await checkNotifications(usable()), "on");
  assert.equal(await checkNotifications(usable({ granted: () => false })), "off");
  assert.equal(await checkNotifications(usable({ subscribed: async () => false })), "off");
  assert.equal(await checkNotifications(usable({ subscribed: async () => { throw Error("no"); } })), "failed");
  assert.equal(await checkNotifications(usable({ subscribed: () => new Promise<boolean>(() => undefined) }), 20), "unknown");
});

test("a check that never settles shows an unknown state with a way to try again, and the retry can succeed", async () => {
  const dom = new JSDOM('<div id="root"></div>');
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, self: dom.window, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(dom.window, 'isSecureContext', { value: true });
  Object.defineProperty(dom.window, 'Notification', { configurable: true, value: { permission: 'granted' } });
  Object.defineProperty(dom.window, 'PushManager', { configurable: true, value: {} });
  Object.assign(globalThis, { Notification: { permission: 'granted' } });
  let calls = 0;
  // The first answer never arrives; the second is a real subscription.
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { serviceWorker: { getRegistration: () => {
    calls += 1;
    return calls === 1 ? new Promise(() => undefined) : Promise.resolve({ pushManager: { getSubscription: async () => ({}) } });
  } } } });
  const container = dom.window.document.querySelector('#root'); assert.ok(container);
  const root = createRoot(container);
  const realSetTimeout = globalThis.setTimeout;
  try {
    // Run the 5 second limit at once, so the test does not wait for it.
    globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...rest: unknown[]) => realSetTimeout(handler as () => void, delay === 5000 ? 0 : delay, ...rest)) as typeof setTimeout;
    await act(async () => root.render(createElement(NotificationsRow)));
    await act(async () => { await new Promise(resolve => realSetTimeout(resolve, 10)); });
    assert.ok(container.textContent?.includes('Could not tell for this browser'), `${container.textContent}`);
    const retry = [...container.querySelectorAll('button')].find(button => button.textContent === 'Try again');
    assert.ok(retry, 'a way to try again');
    await act(async () => { retry.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await act(async () => { await new Promise(resolve => realSetTimeout(resolve, 10)); });
    assert.ok(container.textContent?.includes('On for this browser'), `${container.textContent}`);
    assert.equal([...container.querySelectorAll('button')].some(button => button.textContent === 'Try again'), false);
  } finally { globalThis.setTimeout = realSetTimeout; await act(async () => root.unmount()); dom.window.close(); }
});

test("a check stops waiting the moment the row goes away", async () => {
  const controller = new AbortController();
  const waiting = checkNotifications(usable({ subscribed: () => new Promise<boolean>(() => undefined) }), 60_000, controller.signal);
  controller.abort();
  assert.equal(await waiting, "unknown", "ended by the abort, not by the 60 second limit");
});
