// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import { needsYou, onAt, snapshot } from "./remote-access-snapshots.fixture.ts"
import { remoteAccessWords } from "./remote-access-summary.ts"

const state = (route: ReturnType<typeof snapshot> | null) => ({ route, stayOn: null }) as Parameters<typeof remoteAccessWords>[0]

test("no route reads Off", () => {
  assert.equal(remoteAccessWords(state(null)), "Off")
  assert.equal(remoteAccessWords(state(snapshot())), "Off")
})
test("before the server's first startup check succeeds, the row says possibly live, never Off", () => {
  assert.equal(remoteAccessWords({ route: null, stayOn: null, exposure: "unknown" } as Parameters<typeof remoteAccessWords>[0]), "Unknown, possibly live")
  assert.equal(remoteAccessWords({ route: snapshot(), stayOn: null, exposure: "none" } as Parameters<typeof remoteAccessWords>[0]), "Off")
})
test("an address that is on reads On with where it works", () => {
  assert.equal(remoteAccessWords(state(onAt("https://a.example.test"))), "On · Works from the internet")
  assert.equal(
    remoteAccessWords(state(onAt("https://a.example.test", { reach: "tailnet", check: { vantage: "tailnet", streaming: false } }))),
    "On · Works on devices in your Tailscale network"
  )
})
test("a route being started reads Turning on", () => {
  assert.equal(remoteAccessWords(state(snapshot({ intent: "on", status: "starting" }))), "Turning on")
})
test("a first turn-on that waits for the owner reads Turning on, and one that is down reads Down", () => {
  assert.equal(remoteAccessWords(state(needsYou({ kind: "approve" }))), "Turning on")
  assert.equal(remoteAccessWords(state(needsYou({ kind: "approve", reason: "first-time", disclosures: {} as never, words: { title: "Turn on a temporary address?", body: null, help: null, support: null } }))), "Turning on")
  assert.equal(remoteAccessWords(state(snapshot({ intent: "on", status: "down" }))), "Down")
})
test("a route being turned off reads Turning off; an unconfirmed close reads Needs you", () => {
  assert.equal(remoteAccessWords(state(snapshot({ status: "stopping" }))), "Turning off")
  assert.equal(remoteAccessWords(state(snapshot({ status: "cleanup-unconfirmed", cleanup: { state: "unconfirmed", next: null } }))), "Needs you")
})

test("when the card cannot read remote access, the row gives the card's own words: what happened, then what to do", async () => {
  const { remoteAccessRowWords } = await import("./remote-access-summary.ts")
  const { publicError } = await import("./reachability-errors.ts")
  assert.equal(
    remoteAccessRowWords({ ok: false, ...publicError("service_unreachable") }),
    "DataConnect can’t check remote access right now. Quit DataConnect and open it again."
  )
  assert.equal(remoteAccessRowWords({ ok: false, ...publicError(undefined) }), "Could not check")
  assert.equal(remoteAccessRowWords({ ok: false, ...publicError("not_a_known_code") }), "Could not check")
  assert.equal(remoteAccessRowWords({ ok: true, data: state(null) }), "Off")
})

// Round 8 (F8): a failure the card names, such as a missing background service, is marked on the row, not plain grey text.
test("a named failure or a route that is down marks the Settings row as needing attention; Off and On do not", async () => {
  const { remoteAccessRowNeedsAttention } = await import("./remote-access-summary.ts")
  assert.equal(remoteAccessRowNeedsAttention({ ok: true, data: state(snapshot({ intent: "on", status: "down" })) }), true)
  assert.equal(remoteAccessRowNeedsAttention({ ok: true, data: state(null) }), false)
  assert.equal(remoteAccessRowNeedsAttention({ ok: true, data: state(onAt("https://a.example.test")) }), false)
  assert.equal(remoteAccessRowNeedsAttention({ ok: false, code: "no_such_code", message: "x" }), false)
  assert.equal(remoteAccessRowNeedsAttention({ ok: false, code: "host_system_unsupported", message: "x" }), false, "nothing the owner can repair")
})

// GRAMMAR.md 6: the mark is the attention dot and orange words, not a typed "!".
test("a Settings row with attention carries the attention state mark", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server")
  const React = await import("react"); const { createElement } = React; (globalThis as { React?: unknown }).React = React
  const { Row } = await import("../components/row.tsx")
  const { StateMark } = await import("../components/state-mark.tsx")
  const html = renderToStaticMarkup(createElement(Row, { href: "/x", name: "Remote access", second: createElement(StateMark, { children: "Needs you", tone: "attention" }) }))
  assert.match(html, /data-tone="attention"/)
  assert.match(html, /rr-g-state__dot/)
  assert.doesNotMatch(html, />\s*!\s/)
  const source = await import("node:fs").then((fs) => fs.readFileSync(new URL("./remote-access-row.tsx", import.meta.url), "utf8"))
  assert.match(source, /<StateMark tone="attention">/)
})
