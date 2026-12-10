// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { test } from "node:test"
import { autoScript } from "./seed.ts"

const stream = (name: string, properties: Record<string, unknown>, required: string[]) =>
  ({ name, primary_key: ["id"], schema: { properties: { id: { type: "string" }, ...properties }, required: ["id", ...required] } }) as never

/** The records a practice data source starts with: each one's title is what Explore and Home show for it. */
function titlesOf(manifest: { streams: unknown[] }, as: string): string[] {
  return autoScript(manifest as never, as).messages.flatMap(message =>
    message.type === "RECORD" ? [String((message.data as Record<string, unknown>).name ?? (message.data as Record<string, unknown>).title)] : [])
}

test("a practice record's name is a title a person would give, not the source's id with the field name on the end", () => {
  const manifest = { streams: [stream("items", { name: { type: "string" } }, ["name"]), stream("libraries", { name: { type: "string" } }, ["name"])] }
  const [first, second, ...rest] = titlesOf(manifest, "movie-room")
  assert.equal(rest.length, 0)
  for (const title of [first, second]) {
    assert.doesNotMatch(title!, /-name$/, "no `<id>-name` stand-in")
    assert.doesNotMatch(title!, /^movie-room/)
    assert.match(title!, /^[A-Z][a-z]+( [A-Za-z]+)+$/, "words, as a record's title reads")
  }
  assert.notEqual(first, second, "two kinds of one source do not share a title")
})

test("every practice source gets a real-looking title for the title fields, whatever its id", () => {
  for (const as of ["books", "d", "budget", "music", "travel-budget", "more-deliveries", "laptop"]) {
    const [title] = titlesOf({ streams: [stream("things", { title: { type: "string" } }, ["title"])] }, as)
    assert.doesNotMatch(title!, /-title$|-name$/, as)
    assert.match(title!, / /, `${as}: more than one word`)
  }
})

test("a field that is not a title keeps its stand-in, and a typed field keeps its typed value", () => {
  const manifest = { streams: [stream("things", { note: { type: "string" }, name: { type: "string", format: "date" }, kind: { type: "string", enum: ["a", "b"] } }, ["note", "name", "kind"])] }
  const message = autoScript(manifest as never, "x").messages.find(m => m.type === "RECORD")
  const data = (message as { data: Record<string, unknown> }).data
  assert.equal(data.note, "x-note")
  assert.equal(data.name, "2026-11-20", "a date field is a date, even when it is called name")
  assert.equal(data.kind, "a")
})
