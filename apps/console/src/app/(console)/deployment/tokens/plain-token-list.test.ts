// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { JSDOM } from "jsdom"
import * as React from "react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { buildTokenPractice, tokenGroups } from "./token-model.ts"
mock.module("server-only", { namedExports: {} })
import * as navigation from "next/navigation"
// Recording removal mocks: bulk removal must issue the same per-key request
// the single Remove button issues — the per-token client revoke for a key
// with a registered app, the bearer revoke for a key without one.
const bearerRemovals: string[] = []
const clientTokenRemovals: [string, string][] = []
const wholeClientRemovals: unknown[] = []
let refreshCount = 0
let failingBearerId: string | null = null
let failingClientTokenId: string | null = null
function resetRemovals() {
  bearerRemovals.length = 0
  clientTokenRemovals.length = 0
  wholeClientRemovals.length = 0
  refreshCount = 0
  failingBearerId = null
  failingClientTokenId = null
}
mock.module("next/navigation", {
  namedExports: {
    ...navigation,
    useRouter: () => ({
      refresh() {
        refreshCount++
      },
    }),
  },
})
mock.module(
  new URL("../../settings/owner-sessions-actions.ts", import.meta.url).href,
  {
    namedExports: {
      revokeOwnerBearerAction: async (id: string) => {
        bearerRemovals.push(id)
        return id === failingBearerId
          ? { ok: false, message: "bearer revoke refused" }
          : { ok: true }
      },
    },
  }
)
mock.module(new URL("./actions.ts", import.meta.url).href, {
  namedExports: {
    renameOwnerTokenAction: async () => {},
    revokeOwnerClientTokenAction: async () => {},
    revokeOwnerClientTokenResultAction: async (
      clientId: string,
      tokenId: string
    ) => {
      clientTokenRemovals.push([clientId, tokenId])
      return tokenId === failingClientTokenId
        ? { ok: false, message: "client token revoke refused" }
        : { ok: true }
    },
    revokeOwnerTokenAction: async (formData: unknown) => {
      wholeClientRemovals.push(formData)
    },
  },
})
test("large token groups show five before Show all, with a bulk removal confirmation", async () => {
  const dom = new JSDOM('<div id="root"></div>')
  Object.assign(globalThis, {
    React,
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const root = createRoot(dom.window.document.getElementById("root")!)
  const { PlainTokenList } = await import("./plain-token-list.tsx")
  const sample = buildTokenPractice("many")!
  const groups = tokenGroups(sample.clients, sample.details, sample.owners)
  const buttons = () => [...dom.window.document.querySelectorAll("button")]
  try {
    await act(async () =>
      root.render(
        React.createElement(PlainTokenList, { groups, practice: true })
      )
    )
    // GRAMMAR.md 4: a token's actions are rows, opened from the token's own row.
    const tokenRow = dom.window.document.querySelector<HTMLButtonElement>('button[data-row="token"]')!
    await act(async () => tokenRow.click())
    await act(async () =>
      buttons()
        .find(button => button.textContent === "Show them")!
        .click()
    )
    assert.equal(dom.window.document.querySelectorAll("ul.rr-g-group__body > li").length, 6)
    const all = buttons().find(button => button.textContent === "Show all 73")
    assert.ok(all)
    await act(async () => all.click())
    assert.equal(dom.window.document.querySelectorAll("ul.rr-g-group__body > li").length, 73)
    // The removal row names its consequence; pressing it opens the named confirmation.
    const removal = buttons().find(button => button.textContent?.startsWith("Remove all 73"))
    assert.ok(removal)
    await act(async () => removal.click())
    assert.ok(buttons().some(button => button.textContent === "Remove all 73"))
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

// Two keys with a registered app and one without, in one "Remove all" group:
// the unregistered key used to get no removal request at all when the group
// had a client_id (bulk removal posted only the client_id to the
// whole-client action), so it silently survived.
function mixedGroup() {
  return {
    key: "client-1",
    name: "Backup script",
    createdAt: "2026-11-24T10:00:00Z",
    clientId: "client-1",
    count: 3,
    tokens: [
      { id: "registered-1", createdAt: "2026-11-24T10:00:00Z", clientId: "client-1" },
      { id: "unregistered-1", createdAt: "2026-11-24T10:00:00Z" },
      { id: "registered-2", createdAt: "2026-11-24T10:00:00Z", clientId: "client-1" },
    ],
  }
}
async function renderGroups(groups: ReturnType<typeof mixedGroup>[]) {
  const dom = new JSDOM('<div id="root"></div>')
  Object.assign(globalThis, {
    React,
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const root = createRoot(dom.window.document.getElementById("root")!)
  const { PlainTokenList } = await import("./plain-token-list.tsx")
  const render = async (next: ReturnType<typeof mixedGroup>[]) => {
    await act(async () =>
      root.render(React.createElement(PlainTokenList, { groups: next }))
    )
  }
  await render(groups)
  const buttons = () => [...dom.window.document.querySelectorAll("button")]
  const clickRemoveAll = async () => {
    await act(async () =>
      dom.window.document
        .querySelector<HTMLButtonElement>('button[data-row="token"]')!
        .click()
    )
    await act(async () =>
      buttons()
        .find(button => button.textContent?.startsWith("Remove all 3"))!
        .click()
    )
    const confirm = buttons().find(
      button => button.textContent === "Remove all 3"
    )
    assert.ok(confirm, "bulk removal confirmation button")
    await act(async () => confirm.click())
  }
  return { dom, root, buttons, render, clickRemoveAll }
}
test("Remove all requests removal of registered and unregistered keys alike", async () => {
  resetRemovals()
  const view = await renderGroups([mixedGroup()])
  try {
    await view.clickRemoveAll()
    // Every key got its single-Remove request; none went through the
    // whole-client action that never named the unregistered key.
    assert.deepEqual(clientTokenRemovals, [
      ["client-1", "registered-1"],
      ["client-1", "registered-2"],
    ])
    assert.deepEqual(bearerRemovals, ["unregistered-1"])
    assert.deepEqual(wholeClientRemovals, [])
    assert.equal(refreshCount, 1)
    // The refresh re-renders from the server list, now empty.
    await view.render([])
    assert.match(view.dom.window.document.body.textContent ?? "", /No tokens yet\./)
    assert.equal(
      view.dom.window.document.querySelector('button[data-row="token"]'),
      null
    )
  } finally {
    await act(async () => view.root.unmount())
    view.dom.window.close()
  }
})
test("Remove all names the key that remains when one removal fails", async () => {
  resetRemovals()
  failingBearerId = "unregistered-1"
  const view = await renderGroups([mixedGroup()])
  try {
    await view.clickRemoveAll()
    // The failure does not stop the other keys being attempted.
    assert.deepEqual(clientTokenRemovals, [
      ["client-1", "registered-1"],
      ["client-1", "registered-2"],
    ])
    assert.deepEqual(bearerRemovals, ["unregistered-1"])
    assert.equal(refreshCount, 1)
    // The page names exactly which key was not removed.
    const text = view.dom.window.document.body.textContent ?? ""
    assert.match(
      text,
      /These keys were not removed and still work: Backup script token 2\./
    )
    assert.doesNotMatch(text, /token 1|token 3/)
    // After the refresh the list shows only the remaining key.
    const remaining = mixedGroup()
    remaining.count = 1
    remaining.tokens = [remaining.tokens[1]!]
    await view.render([remaining])
    assert.ok(
      view.dom.window.document.querySelector('button[data-row="token"]')
    )
  } finally {
    await act(async () => view.root.unmount())
    view.dom.window.close()
  }
})
