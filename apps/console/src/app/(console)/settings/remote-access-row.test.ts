// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import { remoteAccessWords } from "./remote-access-summary.ts"

const route = (over: Record<string, unknown> = {}) => ({
  handle: { id: "r1", kind: "session" },
  state: "active",
  routeState: "verified",
  cleanup: { state: "none" },
  verification: { status: "verified", vantage: "public", observedAt: null },
  stopRequested: false,
  ...over,
})
const state = (routes: unknown[], phase: string | null = "verified") => ({
  routes,
  reasons: {},
  lifecycle: phase ? { handle: { id: "r1" }, phase, reason: null, cleanup: "none", stopRequested: false } : undefined,
}) as Parameters<typeof remoteAccessWords>[0]

test("no route reads Off", () => {
  assert.equal(remoteAccessWords(state([], null)), "Off")
})
test("a verified route reads On with where it works", () => {
  assert.equal(remoteAccessWords(state([route()])), "On · Works from the internet")
  assert.equal(
    remoteAccessWords(state([route({ verification: { status: "verified", vantage: "tailnet", observedAt: null } })])),
    "On · Works on your devices"
  )
})
test("a route being started reads Turning on", () => {
  assert.equal(remoteAccessWords(state([route({ routeState: "applying", verification: { status: "unverified", vantage: "public", observedAt: null } })], "applying")), "Turning on")
})
test("a lost route reads Needs your action", () => {
  assert.equal(remoteAccessWords(state([route({ state: "lost" })])), "Needs your action")
})
test("a route the owner turned off reads Off", () => {
  assert.equal(remoteAccessWords(state([route({ state: "released", cleanup: { state: "confirmed" }, stopRequested: true })], null)), "Off")
})

test("when the card cannot read remote access, the row gives the card's own words: what happened, then what to do", async () => {
  const { remoteAccessRowWords } = await import("./remote-access-summary.ts")
  const { publicError } = await import("./reachability-errors.ts")
  assert.equal(
    remoteAccessRowWords({ ok: false, ...publicError("service_unreachable") }),
    "DataConnect's background service isn't running. On the computer that hosts DataConnect, quit and reopen the desktop app. Try again."
  )
  assert.equal(remoteAccessRowWords({ ok: false, ...publicError(undefined) }), "Could not check")
  assert.equal(remoteAccessRowWords({ ok: false, ...publicError("not_a_known_code") }), "Could not check")
  assert.equal(remoteAccessRowWords({ ok: true, data: state([], null) }), "Off")
})

// Round 8 (F8): a failure the card names, such as a missing background service, is marked on the row, not plain grey text.
test("a named failure or a lost route marks the Settings row as needing attention; Off and On do not", async () => {
  const { remoteAccessRowNeedsAttention } = await import("./remote-access-summary.ts")
  assert.equal(remoteAccessRowNeedsAttention({ ok: true, data: state([route({ state: "lost" })]) }), true)
  assert.equal(remoteAccessRowNeedsAttention({ ok: true, data: state([], null) }), false)
  assert.equal(remoteAccessRowNeedsAttention({ ok: true, data: state([route()]) }), false)
  assert.equal(remoteAccessRowNeedsAttention({ ok: false, code: "no_such_code", message: "x" }), false)
})

// GRAMMAR.md 6: the mark is the attention dot and orange words, not a typed "!".
test("a Settings row with attention carries the attention state mark", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server")
  const React = await import("react"); const { createElement } = React; (globalThis as { React?: unknown }).React = React
  const { Row } = await import("../components/row.tsx")
  const { StateMark } = await import("../components/state-mark.tsx")
  const html = renderToStaticMarkup(createElement(Row, { href: "/x", name: "Remote access", second: createElement(StateMark, { children: "Needs your action", tone: "attention" }) }))
  assert.match(html, /data-tone="attention"/)
  assert.match(html, /rr-g-state__dot/)
  assert.doesNotMatch(html, />\s*!\s/)
  const source = await import("node:fs").then((fs) => fs.readFileSync(new URL("./remote-access-row.tsx", import.meta.url), "utf8"))
  assert.match(source, /<StateMark tone="attention">/)
})
