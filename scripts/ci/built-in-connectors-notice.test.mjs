// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest"
import { builtInConnectorsNotice } from "./built-in-connectors-notice.mjs"

const current = "one: built-in 1.2.0, published 1.2.0 (current)"
const old = "two: built-in 0.3.9, published 0.3.41 (outdated)"

describe("notice about old built-in connectors", () => {
  it("does not warn when all are current", () => {
    const notice = builtInConnectorsNotice(0, `> script line\n${current}\n`)
    expect(notice.warning).toBeNull()
    expect(notice.summary).toContain(current)
  })

  it("does not call a connector current that the registry does not list", () => {
    const { warning, summary } = builtInConnectorsNotice(0, "one: built-in 1.2.0, published not listed (not_listed)")
    expect(warning).toBeNull()
    expect(summary.join()).not.toMatch(/all current/u)
  })

  it("names only the old ones, both versions and the repair", () => {
    const { warning } = builtInConnectorsNotice(1, `${current}\n${old}\n`)
    expect(warning).toContain("two: built-in 0.3.9, published 0.3.41")
    expect(warning).toContain("run pin:collection-profiles")
    expect(warning).not.toContain("one:")
  })

  it.each([
    [2, "Could not check built-in collection profiles"],
    [1, "ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL"],
    [0, ""],
    [null, ""],
  ])("never says current when it could not look (exit %s)", (code, output) => {
    const { warning, summary } = builtInConnectorsNotice(code, output)
    expect(warning).toContain("Could not check")
    expect(summary.join()).not.toContain("none is known")
  })
})
