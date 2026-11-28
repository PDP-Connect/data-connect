// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The run-1 tooling: ledger merge and grounding, and the --product copy's commit. No model or world. */

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fragments, sourcesFor } from "./ledger/ground.ts"
import { addFindings, type Ledger, mayMerge, merge } from "./ledger/ledger.ts"
import { headOf } from "./product.ts"

const scratch = () => mkdtempSync(join(process.env.TEST_TMPDIR ?? join(homedir(), ".tmp"), "scenes-run1-"))
const finding = (overrides: Record<string, string> = {}) => ({
  element: "Updates banner",
  kind: "contradicts-facts",
  layer: "truth",
  page: "/sources",
  quote: "Updates are ready for 11 data sources.",
  title: "11 updates, 9 in the catalogue",
  world: "household",
  ...overrides,
})

test("merge: only within one page and world state, with a shared kind or element word; wordings and evidence kept", () => {
  const ledger: Ledger = { entries: [], version: 1 }
  addFindings(ledger, [finding({ evidence: "a" }), finding({ element: "update count banner", evidence: "b", kind: "omits-needed-fact", layer: "alike", title: "the count is wrong" }), finding({ page: "/settings" }), finding({ element: "Home headline", kind: "no-cause" })], "h")
  const [a, b, otherPage, unrelated] = ledger.entries as [any, any, any, any]
  assert.equal(mayMerge(a, b), true, "same page and state, shared word 'banner'")
  assert.equal(mayMerge(a, otherPage), false, "another page")
  assert.equal(mayMerge(a, unrelated), false, "no shared kind or element word")
  merge(ledger, a, b, "h2", "model")
  assert.equal(ledger.entries.length, 3)
  assert.deepEqual(a.wordings, ["11 updates, 9 in the catalogue", "the count is wrong"])
  assert.deepEqual(a.evidence, ["a", "b"])
  assert.equal(a.seen, 2)
  // The merged identity still finds the entry.
  addFindings(ledger, [finding({ element: "update count banner", kind: "omits-needed-fact", layer: "alike" })], "h3")
  assert.equal(ledger.entries.length, 3)
  assert.equal(a.seen, 3)
})

test("grounding finds the source line that prints a quote, and none for words no source prints", () => {
  const root = scratch()
  try {
    mkdirSync(join(root, "apps/console/src"), { recursive: true })
    mkdirSync(join(root, "reference-implementation/server"), { recursive: true })
    writeFileSync(join(root, "apps/console/src/home.tsx"), "export const a = 1\nreturn <h1>Nothing needs you right now</h1>\n")
    assert.deepEqual(fragments("[3] Nothing needs you right now | Synced 12345 ago"), ["Nothing needs you right now"])
    const found = sourcesFor(root, "Nothing needs you right now")
    assert.equal(found[0]?.where, "apps/console/src/home.tsx:2")
    assert.deepEqual(sourcesFor(root, "Words that no file has in it at all"), [])
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})

test("a product worktree's commit is read from its git files", () => {
  const root = scratch()
  try {
    const gitDir = join(root, "repo.git/worktrees/w")
    mkdirSync(join(root, "w"), { recursive: true })
    mkdirSync(join(root, "repo.git/refs/heads"), { recursive: true })
    mkdirSync(gitDir, { recursive: true })
    writeFileSync(join(root, "w/.git"), `gitdir: ${gitDir}\n`)
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/topic\n")
    writeFileSync(join(gitDir, "commondir"), "../..\n")
    writeFileSync(join(root, "repo.git/packed-refs"), "# pack-refs\nabc123 refs/heads/topic\n")
    assert.equal(headOf(join(root, "w")), "abc123")
    writeFileSync(join(root, "repo.git/refs/heads/topic"), "def456\n")
    assert.equal(headOf(join(root, "w")), "def456")
    assert.equal(headOf(join(root, "none")), null)
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})
