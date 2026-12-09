// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { findingsOnChangedLines, parseChangedRanges } from "./lint-changed-lines.mjs"

const diff = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -3,0 +4,2 @@ context",
  "@@ -10 +12 @@ context",
  "@@ -20,3 +21,0 @@ a pure deletion",
].join("\n")

describe("parseChangedRanges", () => {
  it("reads new-side ranges and one-line hunks and ignores deletions", () => {
    expect(parseChangedRanges(diff)).toEqual([[4, 5], [12, 12]])
    expect(parseChangedRanges("@@ -1,2 +0,0 @@")).toEqual([])
  })
})

describe("findingsOnChangedLines", () => {
  const ranges = new Map([["src/a.ts", parseChangedRanges(diff)]])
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

  it("fails when ESLint cannot locate a diagnostic on a source line", () => {
    expect(() => findingsOnChangedLines(result([{ ruleId: null, severity: 2, message: "Parsing error" }]), ranges))
      .toThrow("ESLint diagnostic without a line")
  })

  it("maps absolute eslint paths to repository paths", () => {
    const { added } = findingsOnChangedLines(result([at(4)], "/repo/src/a.ts"), ranges, path => path.replace("/repo/", ""))
    expect(added[0].file).toBe("src/a.ts")
  })
})

function withLintRepo(run) {
  const root = mkdtempSync(join(tmpdir(), "lint-changed-lines-"))
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" })
  const write = (file, body) => writeFileSync(join(root, file), body)
  const commit = (...files) => {
    if (files.length) git("add", "--", ...files)
    git("-c", "user.name=Lint fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "Fixture state")
  }
  const lint = () => spawnSync(process.execPath, [fileURLToPath(new URL("./lint-changed-lines.mjs", import.meta.url)), "HEAD^"], {
    cwd: root,
    encoding: "utf8",
  })
  try {
    git("init", "-q")
    git("config", "core.quotePath", "true")
    write("eslint.config.mjs", `export default [{ ignores: ["ignored.ts"] }, { files: ["**/*.ts"], rules: { "no-unused-vars": "error" } }];`)
    run({ git, write, commit, lint })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

it("checks changed lines of a renamed TypeScript file with a Git-quoted pathname", () => {
  withLintRepo(({ git, write, commit, lint }) => {
    const old = "const oldUnused = 1;\n" + Array.from({ length: 12 }, (_, i) => `export const value${i} = ${i};\n`).join("")
    write("before.ts", old)
    commit("before.ts", "eslint.config.mjs")
    git("mv", "--", "before.ts", "guide café.ts")
    write("guide café.ts", `${old}const newUnused = 2;\n`)
    commit("guide café.ts")
    const result = lint()
    expect(result.status, result.stdout + result.stderr).toBe(1)
    expect(result.stdout).toContain("guide café.ts:14")
    expect(result.stdout).not.toContain("oldUnused")
    expect(result.stdout).toContain("1 older finding")
  })
})

it("passes a new filename with brackets and a leading dash to ESLint as a literal path", () => {
  withLintRepo(({ write, commit, lint }) => {
    commit("eslint.config.mjs")
    write("-[new].ts", "const unused = 1;\n")
    commit("-[new].ts")
    const result = lint()
    expect(result.status, result.stdout + result.stderr).toBe(1)
    expect(result.stdout).toContain("-[new].ts:1")
  })
})

it("reports a TypeScript file that ESLint excludes from its configuration", () => {
  withLintRepo(({ write, commit, lint }) => {
    commit("eslint.config.mjs")
    write("ignored.ts", "const ignored = 1;\n")
    commit("ignored.ts")
    const result = lint()
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain("0 file(s) linted")
    expect(result.stdout).toContain("ignored.ts")
  })
})

it("checks TypeScript when a symbolic link becomes a regular file with the same blob", () => {
  withLintRepo(({ git, write, commit, lint }) => {
    const file = "type-changed.ts"
    write(file, "const unused = 1;\n")
    commit(file, "eslint.config.mjs")

    // Record the link mode in Git without requiring platform-specific symlink permissions.
    const blob = git("rev-parse", `HEAD:${file}`).trim()
    git("update-index", "--cacheinfo", `120000,${blob},${file}`)
    commit()
    const link = lint()
    expect(link.status, link.stdout + link.stderr).toBe(0)
    expect(link.stdout).toContain("no TypeScript files changed")

    commit(file)
    const regular = lint()
    expect(regular.status, regular.stdout + regular.stderr).toBe(1)
    expect(regular.stdout).toContain("type-changed.ts:1")
  })
})
