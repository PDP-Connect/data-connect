// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

mock.module(new URL("./today-preference-action.ts", import.meta.url).href, {
  namedExports: { saveTodayKindVisibility: async () => ({ ok: true }) },
})

test("kind preference presents an enabled switch and keeps app access separate", () => {
  return import("./show-on-today-setting.tsx").then(({ ShowOnTodaySetting }) => {
  const html = renderToStaticMarkup(createElement(ShowOnTodaySetting, { connectionId: "connection", streamName: "messages", initialShow: true }))
  assert.match(html, /aria-checked="true"/)
  assert.match(html, /role="switch"/)
  assert.match(html, /Show on Home/)
  assert.match(html, /Apps can still read it if you allow them\./)
  })
})

test("kind switch shows the one-line notice and no raw error when the saved choice cannot be read", () => {
  return import("./show-on-today-setting.tsx").then(({ ShowOnTodaySetting }) => {
    const html = renderToStaticMarkup(createElement(ShowOnTodaySetting, { connectionId: "connection", streamName: "messages", initialShow: null }))
    assert.ok(html.replaceAll("&#x27;", "'").includes("Couldn’t load your choices for Home."))
    assert.match(html, /aria-checked="false"/)
    assert.doesNotMatch(html, /Could not|\(\d{3}\)|status|HTTP/i)
  })
})
