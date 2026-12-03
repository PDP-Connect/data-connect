// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest"
import { findingsOnChangedLines, parseChangedRanges } from "./lint-changed-lines.mjs"

const diff = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -3,0 +4,2 @@ context",
  "@@ -10 +12 @@ context",
  "@@ -20,3 +21,0 @@ a pure deletion",
  "diff --git a/src/gone.ts b/src/gone.ts",
  "--- a/src/gone.ts",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
].join("\n")

describe("parseChangedRanges", () => {
  it("reads new-side ranges, a one-line hunk, and ignores deletions and removed files", () => {
    const ranges = parseChangedRanges(diff)
    expect(ranges.get("src/a.ts")).toEqual([[4, 5], [12, 12]])
    expect(ranges.has("src/gone.ts")).toBe(false)
  })
})

describe("findingsOnChangedLines", () => {
  const ranges = parseChangedRanges(diff)
  const result = (messages, filePath = "src/a.ts") => [{ filePath, messages }]
  const at = (line, endLine) => ({ line, endLine, ruleId: "no-unused-vars", severity: 2, message: "x" })

  it("keeps a finding on an added line and counts the rest as older", () => {
    const { added, existing } = findingsOnChangedLines(result([at(4), at(7), at(12)]), ranges)
    expect(added.map(f => f.line)).toEqual([4, 12])
    expect(existing).toBe(1)
  })

  it("keeps a multi-line finding that overlaps a changed line", () => {
    expect(findingsOnChangedLines(result([at(2, 4)]), ranges).added).toHaveLength(1)
    expect(findingsOnChangedLines(result([at(6, 11)]), ranges).added).toHaveLength(0)
  })

  it("is clean when the file has findings but none on changed lines", () => {
    const { added, existing } = findingsOnChangedLines(result([at(1), at(30)]), ranges)
    expect(added).toEqual([])
    expect(existing).toBe(2)
  })

  it("keeps a parse error with no line, which reads as line 1", () => {
    const { added } = findingsOnChangedLines(result([{ ruleId: null, severity: 2, message: "Parsing error" }]), parseChangedRanges("+++ b/src/a.ts\n@@ -0,0 +1,3 @@"))
    expect(added).toHaveLength(1)
  })

  it("maps absolute eslint paths to repository paths", () => {
    const { added } = findingsOnChangedLines(result([at(4)], "/repo/src/a.ts"), ranges, path => path.replace("/repo/", ""))
    expect(added[0].file).toBe("src/a.ts")
  })
})
