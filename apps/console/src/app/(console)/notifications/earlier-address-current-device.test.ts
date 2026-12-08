// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act } from "react";
import type { WebPushSubscriptionSummary } from "../lib/ref-client.ts";

const earlier = "https://old.console.example.test";
const current = "https://console.example.test";
const endpoint = "https://push.example.test/old-device";

test("this browser at an earlier address links to turn on alerts at the current address", async (t) => {
  const dom = new JSDOM("<!doctype html><body><div id='fixture'></div></body>", { url: `${earlier}/notifications` });
  const { window } = dom;
  const { document } = window;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const registration = {
    pushManager: { getSubscription: async () => ({ endpoint }) },
    update: async () => undefined,
  };
  Object.assign(window, { isSecureContext: true, PushManager: class {}, Notification: { permission: "granted" } });
  Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, Notification: window.Notification, React, window });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { serviceWorker: { getRegistration: async () => registration }, userAgent: "Chrome" },
  });
  const writes: string[] = [];
  t.mock.method(globalThis, "fetch", (_input: RequestInfo | URL, options?: RequestInit) => {
    const method = options?.method ?? "GET";
    if (method !== "GET") {
      writes.push(method);
    }
    return Response.json({ data: [] });
  });
  const { createRoot } = await import("react-dom/client");
  const { WebPushSettings } = await import("../components/web-push-settings.tsx");
  const container = document.querySelector("#fixture");
  assert.ok(container);
  const root = createRoot(container);

  try {
    await act(() => {
      root.render(React.createElement(WebPushSettings, {
        plain: true,
        config: { current_web_origin: current, enabled: true, object: "web_push_config", public_key: "fixture", unavailable_reason: null },
        subscriptions: [{ device_label: "This browser", endpoint, revoked_at: null, web_origin: earlier } as WebPushSubscriptionSummary],
      }));
      return Promise.resolve();
    });
    const text = container.textContent ?? "";
    assert.ok(!text.includes("Checking this device"));
    assert.ok(text.includes("Turned on at an earlier address"));
    assert.ok(!text.includes("Other devices that get notifications"), "this browser is not another device");
    const link = [...container.querySelectorAll("a")].find((item) => item.textContent === "Turn on alerts here");
    assert.equal(link?.getAttribute("href"), `${current}/notifications`);
    assert.deepEqual(writes, [], "opening the page does not subscribe or remove anything");
  } finally {
    await act(async () => root.unmount());
    if (navigatorDescriptor) {
      Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "navigator");
    }
    window.close();
  }
});
