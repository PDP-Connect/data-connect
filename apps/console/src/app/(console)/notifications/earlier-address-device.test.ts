// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WebPushSettings } from "../components/web-push-settings.tsx";
import type { WebPushSubscriptionSummary } from "../lib/ref-client.ts";

Object.assign(globalThis, { React });
const current = "https://console.example.test";
const earlierLabel = "Turned on at an earlier address";
const row = (label: string, origin: string | null) => ({
  device_label: label, endpoint: `https://push.example.test/${label}`, revoked_at: null, user_agent: null, web_origin: origin,
}) as WebPushSubscriptionSummary;

test("only a device with a different recorded address offers Remove and Turn on alerts here", () => {
  const html = renderToStaticMarkup(React.createElement(WebPushSettings, {
    plain: true,
    config: { current_web_origin: current, enabled: true, object: "web_push_config", public_key: "fixture", unavailable_reason: null },
    subscriptions: [row("Earlier", "https://old.console.example.test"), row("Current", current), row("Historical", null)],
  }));
  const { document } = new JSDOM(html).window;
  const rows = [...document.querySelectorAll("li")];
  assert.equal(rows.length, 3);
  const earlier = rows.find(item => item.textContent?.includes("Earlier"));
  const currentRow = rows.find(item => item.textContent?.includes("Current"));
  const historical = rows.find(item => item.textContent?.includes("Historical"));
  assert.ok(earlier);
  assert.ok(earlier.textContent?.includes(earlierLabel));
  assert.ok(earlier?.textContent?.includes("Turn on alerts here"));
  assert.ok([...earlier.querySelectorAll("button")].some(button => button.textContent === "Remove"));
  for (const device of [currentRow, historical]) {
    assert.ok(device);
    assert.ok(!device.textContent?.includes(earlierLabel));
    assert.ok(!device.textContent?.includes("Turn on alerts here"));
  }
});
