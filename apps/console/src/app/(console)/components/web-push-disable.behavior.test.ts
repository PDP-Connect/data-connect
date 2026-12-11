// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act } from "react";
import type { WebPushSubscriptionSummary } from "../lib/ref-client.ts";

test("local unsubscribe stays off when server cleanup fails and can be retried", async () => {
  const dom = new JSDOM("<!doctype html><body></body>", { url: "https://example.test" });
  const endpoint = "https://push.example/test";
  let local = true;
  let deletes = 0;
  const subscription = { endpoint, unsubscribe: async () => { local = false; return true; } };
  const registration = { update: async () => {}, pushManager: { getSubscription: async () => local ? subscription : null } };
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "Chrome", serviceWorker: { getRegistration: async () => registration } } });
  Object.assign(dom.window, { isSecureContext: true, PushManager: class {}, Notification: { permission: "granted" } });
  Object.assign(globalThis, { Notification: dom.window.Notification });
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    if (options?.method === "DELETE") { deletes++; return new Response("{}", { status: deletes === 1 ? 503 : 200 }); }
    return Response.json({ data: [] });
  };
  const { createRoot } = await import("react-dom/client");
  const { WebPushSettings } = await import("./web-push-settings.tsx");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  const button = (label: string, last = false) => { const buttons = [...container.querySelectorAll("button")].filter(node => node.textContent === label); return last ? buttons.at(-1) : buttons[0]; };
  try {
    await act(async () => root.render(React.createElement(WebPushSettings, { plain: true, config: { enabled: true, object: "web_push_config", public_key: "test", unavailable_reason: null }, subscriptions: [{ endpoint, device_label: "This browser", revoked_at: null } as WebPushSubscriptionSummary] })));
    assert.match(container.textContent ?? "", /On for this browser/);
    await act(async () => button("Turn off")!.click());
    await act(async () => button("Turn off", true)!.click());
    assert.equal(local, false);
    assert.doesNotMatch(container.textContent ?? "", /On for this browser|Other devices that get notifications/);
    assert.match(container.textContent ?? "", /Off on this browser[\s\S]*removal from the server/);
    assert.ok(button("Retry removal"));
    await act(async () => button("Retry removal")!.click());
    assert.equal(deletes, 2);
    assert.equal(button("Retry removal"), undefined);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = previousFetch;
    dom.window.close();
  }
});
