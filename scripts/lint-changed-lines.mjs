#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Runs eslint on the TypeScript files a pull request changes and fails only on findings that sit on lines the
// pull request added or changed. Findings that were already in those files are listed as a count and never fail the job,
// so the existing backlog does not block anyone while new findings cannot be added.
//
// Usage: node scripts/lint-changed-lines.mjs [base-ref]   (default: origin/$GITHUB_BASE_REF, else origin/integration)
// The base is compared at the merge base with HEAD, so commits that landed on the base after the branch forked do not count.

import { spawnSync } from "node:child_process"
import { isMainModule } from "./is-main-module.js"

/** The files eslint.config.js lints. */
export const LINTED_FILE = /\.(?:ts|tsx)$/

/** New-side line ranges per file, from `git diff -U0` output. A pure deletion adds no lines. */
export function parseChangedRanges(diffText) {
  const ranges = new Map()
  let file = null
  for (const line of diffText.split("\n")) {
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim()
      file = target === "/dev/null" ? null : target.replace(/^b\//, "")
      if (file && !ranges.has(file)) ranges.set(file, [])
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (hunk && file) {
      const start = Number(hunk[1])
      const count = hunk[2] === undefined ? 1 : Number(hunk[2])
      if (count > 0) ranges.get(file).push([start, start + count - 1])
    }
  }
  return ranges
}

/** Split eslint's JSON results into findings on changed lines and the number of older findings left alone. */
export function findingsOnChangedLines(results, ranges, toRelative = path => path) {
  const added = []
  let existing = 0
  for (const result of results) {
    const spans = ranges.get(toRelative(result.filePath)) ?? []
    for (const message of result.messages) {
      const first = message.line ?? 1
      const last = message.endLine ?? first
      if (spans.some(([from, to]) => first <= to && last >= from)) {
        added.push({ file: toRelative(result.filePath), line: first, ruleId: message.ruleId, severity: message.severity, message: message.message })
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

function main() {
  const base = process.argv[2] ?? (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : "origin/integration")
  const mergeBase = git(["merge-base", base, "HEAD"]).trim()
  const files = git(["diff", "--name-only", "--diff-filter=ACMR", mergeBase, "HEAD"])
    .split("\n")
    .filter(name => LINTED_FILE.test(name))
  if (files.length === 0) {
    console.log("[lint-changed-lines] no TypeScript files changed; nothing to lint")
    return 0
  }
  const ranges = parseChangedRanges(git(["diff", "-U0", "--no-color", "--diff-filter=ACMR", mergeBase, "HEAD", "--", ...files]))
  const root = git(["rev-parse", "--show-toplevel"]).trim()
  const run = spawnSync("npx", ["eslint", "--format", "json", "--no-warn-ignored", ...files], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  })
  let results
  try {
    results = JSON.parse(run.stdout)
  } catch {
    console.error(`[lint-changed-lines] eslint did not produce JSON (exit ${run.status}):\n${run.stderr}`)
    return 2
  }
  const prefix = `${root}/`
  const { added, existing } = findingsOnChangedLines(results, ranges, path => (path.startsWith(prefix) ? path.slice(prefix.length) : path))
  for (const finding of added) {
    const level = finding.severity === 2 ? "error" : "warning"
    console.log(`::${level} file=${finding.file},line=${finding.line}::${finding.ruleId ?? "parse error"}: ${finding.message}`)
    console.log(`${finding.file}:${finding.line}  ${finding.ruleId ?? "parse error"}  ${finding.message}`)
  }
  console.log(
    `[lint-changed-lines] ${files.length} file(s) linted against ${mergeBase.slice(0, 10)}: ${added.length} finding(s) on changed lines, ${existing} older finding(s) ignored`
  )
  return added.length > 0 ? 1 : 0
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exit(main())
}
