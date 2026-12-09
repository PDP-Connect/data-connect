// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ALL_ENTRIES, installed } from "../../sources/add/add-flow-fixtures.ts"

Object.assign(globalThis, { React })
let catalogOffline = false
mock.module("server-only", { namedExports: {} })
mock.module(
  new URL("../../components/recordroom-shell-with-palette.tsx", import.meta.url)
    .href,
  {
    namedExports: {
      RecordroomShellWithPalette: ({
        children,
      }: {
        children: React.ReactNode
      }) => React.createElement("main", null, children),
    },
  }
)
mock.module(new URL("../owner-sessions-data.ts", import.meta.url).href, {
  namedExports: { loadOwnerSessionInventory: async () => ({ bearers: [], enabled: true, isAdmin: true, sessions: [] }), personMayChangeInstall: async () => true },
})
mock.module(
  new URL("../../sources/add/add-source-catalog-read.ts", import.meta.url).href,
  {
    namedExports: {
      readAddSourceCatalog: async () => {
        if (!catalogOffline) throw Error("catalog read failed (500): manifest request failed")
        return {
          catalog: ALL_ENTRIES,
          catalogNotFresh: { fetchedAt: null },
          existingConnectionCounts: { chase: 1 },
          lifecycleFor: (entry: { connectorKey: string }) => entry.connectorKey === "chase" ? {
            ...installed("chase"),
            catalog: { bindings: {}, connector_id: "chase", connector_key: "chase", digest: "sha256:bbbb", latest: true, version: "1.3.0" },
          } : null,
        }
      },
    },
  }
)
test("a catalog read failure renders recovery text rather than rejecting the page", async () => {
  const { default: Page } = await import("../data-source-updates/page.tsx")
  const html = renderToStaticMarkup(await Page())
  assert.match(html, /Couldn&#x27;t check for data source updates/i)
  assert.match(html, /Copy details for support/)
  assert.match(html, /<a [^>]*href="\/server-checks"[^>]*>Server checks<\/a>/)
  assert.doesNotMatch(html, /manifest request|\(500\)/)
})

test("a kept catalog keeps both versions beside the Server checks recovery", async () => {
  catalogOffline = true
  const { default: Page } = await import("../data-source-updates/page.tsx")
  const tree = React.createElement(AppRouterContext.Provider, { value: { refresh() {} } as never }, await Page())
  const html = renderToStaticMarkup(tree)
  assert.match(html, /DataConnect couldn&#x27;t reach the update catalog\./)
  assert.match(html, /href="\/server-checks"[^>]*>Server checks</)
  assert.match(html, /1\.2\.3 → 1\.3\.0/)
})
