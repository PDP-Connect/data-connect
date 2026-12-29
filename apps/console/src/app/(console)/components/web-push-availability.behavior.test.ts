// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act } from "react";
import type { WebPushConfig } from "../lib/ref-client.ts";
import { describeWebPushUnavailable, type WebPushUnavailableCause } from "../lib/web-push-availability.ts";

// The Notifications page in a real (simulated) browser, once per cause: the
// owner sees that cause's sentence and its action, and no button that cannot work.

const READY: WebPushConfig = { enabled: true, object: "web_push_config", public_key: "key", unavailable_reason: null };

interface Browser {
  endpoint?: string;
  notification?: { permission: NotificationPermission };
  pushManager?: boolean;
  secure?: boolean;
  serviceWorker?: boolean;
}

const CAPABLE: Browser = { notification: { permission: "default" }, pushManager: true, secure: true, serviceWorker: true };

const CASES: ReadonlyArray<[WebPushUnavailableCause, WebPushConfig, Browser]> = [
  ["no_encryption_key", { ...READY, enabled: false, public_key: null, unavailable_cause: "no_encryption_key" }, CAPABLE],
  ["incomplete_override", { ...READY, enabled: false, public_key: null, unavailable_cause: "incomplete_override" }, CAPABLE],
  ["stored_keys_unreadable", { ...READY, enabled: false, public_key: null, unavailable_cause: "stored_keys_unreadable" }, CAPABLE],
  ["not_configured", { ...READY, enabled: false, public_key: null, unavailable_cause: "not_configured" }, CAPABLE],
  ["server_not_ready", { ...READY, enabled: false, public_key: null, unavailable_cause: "keys_expired" as WebPushConfig["unavailable_cause"] }, CAPABLE],
  ["insecure_context", READY, { ...CAPABLE, secure: false }],
  ["no_service_worker", READY, { ...CAPABLE, serviceWorker: false }],
  ["no_push_api", READY, { ...CAPABLE, pushManager: false }],
  ["no_notification_api", READY, { ...CAPABLE, notification: undefined }],
  ["permission_denied", READY, { ...CAPABLE, notification: { permission: "denied" } }],
];

async function renderNotificationsPage(config: WebPushConfig, browser: Browser, offerOnWait = false) {
  const dom = new JSDOM("<!doctype html><body></body>", { url: "https://example.test/notifications" });
  const registration = { update: async () => {}, pushManager: { getSubscription: async () => browser.endpoint ? { endpoint: browser.endpoint } : null } };
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "Chrome", ...(browser.serviceWorker ? { serviceWorker: { getRegistration: async () => registration } } : {}) },
  });
  Object.assign(dom.window, { isSecureContext: browser.secure === true });
  if (browser.pushManager) Object.assign(dom.window, { PushManager: class {} });
  if (browser.notification) Object.assign(dom.window, { Notification: browser.notification });
  Object.assign(globalThis, { Notification: browser.notification });
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ data: [] });
  const { createRoot } = await import("react-dom/client");
  const { WebPushSettings } = await import("./web-push-settings.tsx");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(React.createElement(WebPushSettings, { plain: true, config, offerOnWait, subscriptions: [] })));
  return {
    container,
    async close() {
      await act(async () => root.unmount());
      globalThis.fetch = previousFetch;
      dom.window.close();
    },
  };
}

for (const [cause, config, browser] of CASES) {
  test(`the Notifications page explains ${cause} and offers its fix`, async () => {
    const page = await renderNotificationsPage(config, browser);
    try {
      const text = page.container.textContent ?? "";
      const copy = describeWebPushUnavailable(cause);
      assert.ok(text.includes(copy.sentence), `${cause}: ${text}`);
      const buttons = [...page.container.querySelectorAll("button")].map((node) => node.textContent);
      assert.ok(!buttons.includes("Turn on notifications"), `${cause} must not offer setup`);
      if (cause === "permission_denied") {
        assert.ok(buttons.includes("Check again"));
      } else {
        assert.ok(text.includes(copy.action), `${cause}: ${text}`);
      }
      if (copy.href) assert.equal(page.container.querySelector(`a[href="${copy.href}"]`)?.textContent, copy.action);
      assert.doesNotMatch(text, /PDPP|VAPID|environment|Checking this device/);
    } finally {
      await page.close();
    }
  });
}

test("a capable browser with a ready server offers setup", async () => {
  const page = await renderNotificationsPage(READY, CAPABLE);
  try {
    const buttons = [...page.container.querySelectorAll("button")].map((node) => node.textContent);
    assert.ok(buttons.includes("Turn on notifications"));
  } finally {
    await page.close();
  }
});

test("Home leaves out the whole notification offer when setup is unavailable", async () => {
  for (const [cause, config, browser] of CASES) {
    const page = await renderNotificationsPage(config, browser, true);
    try {
      assert.equal(page.container.textContent, "", cause);
    } finally {
      await page.close();
    }
  }
});

test("Home offers an enabled notification button on a capable browser", async () => {
  const page = await renderNotificationsPage(READY, CAPABLE, true);
  try {
    const button = page.container.querySelector("button");
    assert.equal(button?.textContent, "Turn on notifications");
    assert.equal(button?.disabled, false);
  } finally {
    await page.close();
  }
});

test("Home offers notifications again when sign-out ended registration but the browser kept its subscription", async () => {
  const page = await renderNotificationsPage(READY, {
    ...CAPABLE, endpoint: "https://push.example/device", notification: { permission: "granted" },
  }, true);
  try {
    assert.equal(page.container.querySelector("button")?.textContent, "Turn on notifications");
  } finally {
    await page.close();
  }
});
