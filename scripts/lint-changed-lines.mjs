#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Runs eslint on the TypeScript files a pull request changes. The lint gate fails on findings that
// overlap added or changed lines. It counts findings on other lines and reports files the configuration excludes.
//
// Usage: node scripts/lint-changed-lines.mjs [base-ref]   (default: origin/$GITHUB_BASE_REF, else origin/integration)
// The base is compared at the merge base with HEAD, so commits that landed on the base after the branch forked do not count.

import { spawnSync } from "node:child_process"
import { relative, sep } from "node:path"
import { ESLint } from "eslint"
import { isMainModule } from "./is-main-module.js"

/** The files eslint.config.js lints. */
export const LINTED_FILE = /\.(?:ts|tsx)$/

/** New-side line ranges from a diff between two blobs. A pure deletion adds no lines. */
export function parseChangedRanges(diffText) {
  const ranges = []
  for (const line of diffText.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (!hunk) continue
    const start = Number(hunk[1])
    const count = hunk[2] === undefined ? 1 : Number(hunk[2])
    if (count > 0) ranges.push([start, start + count - 1])
  }
  return ranges
}

/** Split eslint's JSON results into findings on changed lines and the number of older findings left alone. */
export function findingsOnChangedLines(results, ranges, toRelative = path => path) {
  const added = []
  let existing = 0
  for (const result of results) {
    const file = toRelative(result.filePath)
    const spans = ranges.get(file) ?? []
    for (const message of result.messages) {
      if (message.line === undefined) throw new Error(`ESLint diagnostic without a line in ${file}: ${message.message}`)
      const first = message.line
      const last = message.endLine ?? first
      if (spans.some(([from, to]) => first <= to && last >= from)) {
        added.push({ file, line: first, ruleId: message.ruleId, severity: message.severity, message: message.message })
      } else {
        existing += 1
      }
    }
  }
  return { added, existing }
}

function git(args) {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

function changedTypeScriptRanges(mergeBase) {
  // Each raw record has blob ids and NUL-delimited paths. A rename adds a second path.
  // Diff the blobs to preserve the old contents across a rename and avoid decoding patch headers.
  const records = git(["diff", "--raw", "-z", "--no-abbrev", "--find-renames", "--diff-filter=ACMRT", mergeBase, "HEAD"]).split("\0")
  const ranges = new Map()
  for (let index = 0; index < records.length - 1;) {
    const [, afterMode, before, after, status] = records[index++].split(" ")
    const firstPath = records[index++]
    const path = /^[RC]/.test(status) ? records[index++] : firstPath
    if (!afterMode.startsWith("100") || !LINTED_FILE.test(path)) continue
    // A former symlink has no old source lines, even if its blob matches the new file.
    if (status === "A" || status === "T") ranges.set(path, [[1, Infinity]])
    else if (before === after) ranges.set(path, [])
    else ranges.set(path, parseChangedRanges(git(["diff", "-U0", "--text", "--no-ext-diff", "--no-color", before, after])))
  }
  return ranges
}

const escapeAnnotation = (value) => value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")

async function main() {
  const base = process.argv[2] || process.env.LINT_BASE_REF || (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : "origin/integration")
  const baseCommit = git(["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]).trim()
  const mergeBase = git(["merge-base", baseCommit, "HEAD"]).trim()
  const ranges = changedTypeScriptRanges(mergeBase)
  const files = [...ranges.keys()]
  if (files.length === 0) {
    console.log("[lint-changed-lines] no TypeScript files changed; nothing to lint")
    return 0
  }
  const root = git(["rev-parse", "--show-toplevel"]).trim()
  const eslint = new ESLint({ cwd: root, globInputPaths: false, warnIgnored: false })
  const ignored = await Promise.all(files.map(file => eslint.isPathIgnored(file)))
  const selected = files.filter((_, index) => !ignored[index])
  const excluded = files.filter((_, index) => ignored[index])
  const results = selected.length ? await eslint.lintFiles(selected) : []
  const toRelative = path => relative(root, path).split(sep).join("/")
  const checked = new Set(results.map(result => toRelative(result.filePath)))
  const missing = selected.filter(file => !checked.has(file))
  if (missing.length) throw new Error(`ESLint returned no result for ${missing.map(file => JSON.stringify(file)).join(", ")}`)
  const { added, existing } = findingsOnChangedLines(results, ranges, toRelative)
  for (const finding of added) {
    const level = finding.severity === 2 ? "error" : "warning"
    const file = escapeAnnotation(finding.file).replaceAll(",", "%2C").replaceAll(":", "%3A")
    const message = escapeAnnotation(`${finding.ruleId ?? "parse error"}: ${finding.message}`)
    console.log(`::${level} file=${file},line=${finding.line}::${message}`)
    console.log(`${finding.file}:${finding.line}  ${finding.ruleId ?? "parse error"}  ${finding.message}`)
  }
  if (excluded.length) console.log(`[lint-changed-lines] ESLint excludes ${excluded.map(file => JSON.stringify(file)).join(", ")}`)
  console.log(
    `[lint-changed-lines] ${checked.size} file(s) linted against ${mergeBase.slice(0, 10)}: ${added.length} finding(s) on changed lines, ${existing} older finding(s) ignored`
  )
  return added.length > 0 ? 1 : 0
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    process.exitCode = await main()
  } catch (error) {
    console.error(`[lint-changed-lines] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}
