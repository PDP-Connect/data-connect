// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { act } from "react";
import { JSDOM } from "jsdom";
import { buildWebhookPractice } from "./webhook-model.ts";
mock.module(new URL("./disable-action.ts", import.meta.url).href, { namedExports: { disableSubscriptionAction: async () => {} } });
test("support copy includes only the displayed delivery facts", async () => {
  const dom = new JSDOM("<!doctype html><body><div id='root'></div></body>", { url: "https://console.example/event-subscriptions/sub-1" });
  let copied = "";
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(dom.window.navigator, "clipboard", { value: { writeText: async (text: string) => { copied = text; } } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  const { createRoot } = await import("react-dom/client");
  const { WebhookDetail } = await import("./webhook-view.tsx");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const attempt = { attempt_id: 1, error: null, event_id: "event-1", event_type: "records.changed", latency_ms: null, queue_id: 1, response_snippet: null, status_code: null, attempted_at: "2026-11-24T10:00:00Z", ok: false, internal_note: "extra-fixture-diagnostic" };
  const row = { ...buildWebhookPractice("states")![2]!, callback_url: "https://updates.example/hook", scope: null, subject_id: "owner", recent_attempts: [attempt] };
  try {
    await act(async () => root.render(React.createElement(WebhookDetail, { row })));
    assert.doesNotMatch(container.textContent ?? "", /extra-fixture-diagnostic/);
    assert.match(container.textContent ?? "", /Delivery failed/);
    assert.doesNotMatch(container.textContent ?? "", /did not arrive/);
    const copy = [...container.querySelectorAll("button")].find(button => button.textContent === "Copy details for support");
    assert.ok(copy);
    await act(async () => copy.click());
    assert.deepEqual(JSON.parse(JSON.parse(copied).details), {
      attempt_id: attempt.attempt_id, attempted_at: attempt.attempted_at, ok: false,
    });
    assert.doesNotMatch(copied, /extra-fixture-diagnostic|internal_note/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});


test("stopped deliveries do not promise an address fix or a retry", async () => {
  Object.assign(globalThis, { React });
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { WebhookDetail } = await import("./webhook-view.tsx");
  const row = { ...buildWebhookPractice("states")![2]!, callback_url: "https://updates.example/hook", scope: null, subject_id: "owner", recent_attempts: [] };
  const html = renderToStaticMarkup(React.createElement(WebhookDetail, { row }));
  assert.match(html, /Ask the app to check its webhook setup/);
  assert.doesNotMatch(html, /fixing its address|turn them back on after/);
});
