// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { JSDOM } from "jsdom"
import { WebPushSettings } from "../components/web-push-settings.tsx"
;(globalThis as typeof globalThis & { React: typeof React }).React = React
for (const practice of [
  "off",
  "on",
  "blocked",
  "unsupported",
  "insecure",
  "devices",
]) {
  test(`notifications practice ${practice} renders without technical copy`, () => {
    const html = renderToStaticMarkup(
      React.createElement(WebPushSettings, {
        config: {
          object: "web_push_config",
          unavailable_reason: null,
          enabled: true,
          public_key: "practice-key",
        },
        subscriptions: [],
        practice,
      })
    )
    const document = new JSDOM(html).window.document
    assert.equal(document.querySelectorAll("details").length, 0)
    assert.doesNotMatch(
      document.body.textContent ?? "",
      /VAPID|PDPP|owner|connector|heartbeat|environment/
    )
    if (practice === "on")
      assert.match(document.body.textContent!, /Send a test/)
    if (practice === "blocked")
      assert.match(document.body.textContent!, /Check again/)
  })
}

test("an unsupported browser has a next step", () => {
  const html = renderToStaticMarkup(
    React.createElement(WebPushSettings, {
      plain: true,
      practice: "unsupported",
      config: {
        object: "web_push_config",
        enabled: true,
        public_key: "practice",
        unavailable_reason: null,
      },
      subscriptions: [],
    })
  )
  assert.match(html, /Chrome, Edge or Firefox/)
})

test("blocked practice markup does not depend on the rendering browser", () => {
  const props = {
    plain: true,
    practice: "blocked",
    config: {
      object: "web_push_config" as const,
      enabled: true,
      public_key: "practice",
      unavailable_reason: null,
    },
    subscriptions: [],
  }
  const first = renderToStaticMarkup(
    React.createElement(WebPushSettings, props)
  )
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator")
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "Chrome" },
  })
  try {
    assert.equal(
      renderToStaticMarkup(React.createElement(WebPushSettings, props)),
      first
    )
  } finally {
    if (original) Object.defineProperty(globalThis, "navigator", original)
    else Reflect.deleteProperty(globalThis, "navigator")
  }
})

test("the Notifications devices scene distinguishes identical labels", () => {
  const html = renderToStaticMarkup(
    React.createElement(WebPushSettings, {
      plain: true,
      practice: "devices",
      deviceZone: "America/Chicago",
      deviceNow: Date.parse("2026-12-06T16:00:00Z"),
      config: { object: "web_push_config", enabled: true, public_key: "practice", unavailable_reason: null },
      subscriptions: [],
    })
  )
  const { document } = new JSDOM(html).window
  const rows = [...document.querySelectorAll("li")].map((row) => row.textContent)
  assert.equal(rows.length, 2)
  assert.match(rows[0] ?? "", /DataConnect browser.*Added Dec\u00a03 · last used today/u)
  assert.match(rows[1] ?? "", /DataConnect browser.*Added Dec\u00a02 · last used Dec\u00a05/u)
})
