// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto"
import { lstatSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs"
import { join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"

const hash = value => createHash("sha256").update(value).digest("hex")

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

export function manifestFor(root) {
  const absoluteRoot = resolve(root)
  const entries = []
  let totalBytes = 0

  function visit(path) {
    const relativePath = relative(absoluteRoot, path).split(sep).join("/") || "."
    const stat = lstatSync(path)
    const mode = stat.mode & 0o777

    if (stat.isDirectory()) {
      entries.push({ kind: "directory", mode, path: relativePath, mtimeMs: stat.mtimeMs })
      for (const name of readdirSync(path).sort(compareNames)) visit(join(path, name))
      return
    }

    if (stat.isSymbolicLink()) {
      const target = readlinkSync(path)
      entries.push({
        kind: "symlink",
        mode,
        mtimeMs: stat.mtimeMs,
        path: relativePath,
        target,
      })
      return
    }

    if (!stat.isFile()) {
      throw new Error(`Unsupported Console build output entry: ${relativePath}`)
    }

    const contents = readFileSync(path)
    totalBytes += contents.length
    entries.push({
      kind: "file",
      mode,
      mtimeMs: stat.mtimeMs,
      path: relativePath,
      sha256: hash(contents),
      size: contents.length,
    })
  }

  visit(absoluteRoot)
  entries.sort((left, right) => compareNames(left.path, right.path))
  return { entries, totalBytes }
}

function contentIdentity(entry) {
  const { mtimeMs: _mtimeMs, ...identity } = entry
  return identity
}

export function compareManifests(first, second) {
  const firstByPath = new Map(first.entries.map(entry => [entry.path, entry]))
  const secondByPath = new Map(second.entries.map(entry => [entry.path, entry]))
  const paths = [...new Set([...firstByPath.keys(), ...secondByPath.keys()])].sort(compareNames)
  const contentDifferences = []
  const timestampDifferences = []

  for (const path of paths) {
    const firstEntry = firstByPath.get(path) ?? null
    const secondEntry = secondByPath.get(path) ?? null

    if (
      firstEntry === null ||
      secondEntry === null ||
      JSON.stringify(contentIdentity(firstEntry)) !== JSON.stringify(contentIdentity(secondEntry))
    ) {
      contentDifferences.push({ first: firstEntry, path, second: secondEntry })
      continue
    }

    if (firstEntry.mtimeMs !== secondEntry.mtimeMs) {
      timestampDifferences.push({
        firstMtimeMs: firstEntry.mtimeMs,
        path,
        secondMtimeMs: secondEntry.mtimeMs,
      })
    }
  }

  return { contentDifferences, timestampDifferences }
}

function readManifest(path) {
  return JSON.parse(readFileSync(path, "utf8"))
}

function main(args) {
  const [command, ...values] = args
  if (command === "write") {
    const [root, output] = values
    if (!root || !output || values.length !== 2) {
      throw new Error("Usage: console-build-output-manifest.mjs write <build-dir> <manifest.json>")
    }
    const manifest = manifestFor(root)
    writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`)
    const files = manifest.entries.filter(entry => entry.kind === "file").length
    const symlinks = manifest.entries.filter(entry => entry.kind === "symlink").length
    console.log(`Console output: ${files} files, ${symlinks} symlinks, ${manifest.totalBytes} bytes`)
    return
  }

  if (command === "compare") {
    const [firstPath, secondPath, reportPath] = values
    if (!firstPath || !secondPath || !reportPath || values.length !== 3) {
      throw new Error("Usage: console-build-output-manifest.mjs compare <first.json> <second.json> <report.json>")
    }
    const first = readManifest(firstPath)
    const second = readManifest(secondPath)
    const comparison = compareManifests(first, second)
    const report = {
      contentDifferences: comparison.contentDifferences,
      first: { entries: first.entries.length, totalBytes: first.totalBytes },
      second: { entries: second.entries.length, totalBytes: second.totalBytes },
      timestampDifferences: comparison.timestampDifferences,
    }
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)
    console.log(
      `Console output comparison: ${comparison.contentDifferences.length} content/path differences, ` +
        `${comparison.timestampDifferences.length} timestamp-only differences`
    )
    const logLimit = 100
    for (const difference of comparison.contentDifferences.slice(0, logLimit)) {
      console.log(
        `${difference.path}: first=${JSON.stringify(difference.first)} second=${JSON.stringify(difference.second)}`
      )
    }
    for (const difference of comparison.timestampDifferences.slice(0, logLimit)) {
      console.log(
        `${difference.path}: mtime ${difference.firstMtimeMs} -> ${difference.secondMtimeMs}`
      )
    }
    if (comparison.contentDifferences.length > logLimit || comparison.timestampDifferences.length > logLimit) {
      console.log(`Remaining differences are in ${reportPath}`)
    }
    if (comparison.contentDifferences.length > 0) process.exitCode = 1
    return
  }

  throw new Error("Usage: console-build-output-manifest.mjs <write|compare> ...")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.stack : error)
    process.exitCode = 1
  }
}
