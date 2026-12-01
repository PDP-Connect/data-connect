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
  assert.match(html, /Show on Today/)
  assert.match(html, /Apps can still read it if you allow them\./)
  })
})
