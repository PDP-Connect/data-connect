#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// CI tests, the Docker image and the desktop app must launch the same Chromium.
// Each Patchright or Playwright version fixes one Chromium revision, and three
// lock files decide which version each target gets:
//
//   pnpm-lock.yaml                   patchright, patchright-core: CI and the
//                                    Docker image (which installs the
//                                    reference implementation's exact pin)
//   pdpp-runtime/pnpm-lock.yaml      patchright, patchright-core: the desktop
//                                    connector runtime
//   playwright-runner/pnpm-lock.yaml
//                                    playwright-core: the Chromium the desktop
//                                    release bundles
//
// This check fails when any of those entries, at any depth, resolves to a
// different version. Bump them together.

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { isMainModule } from "./is-main-module.js"
import { lockPackages } from "./pnpm-lock-packages.mjs"

export const LOCKS = [
  { path: "pnpm-lock.yaml", packages: ["patchright", "patchright-core"] },
  {
    path: "pdpp-runtime/pnpm-lock.yaml",
    packages: ["patchright", "patchright-core"],
  },
  {
    path: "playwright-runner/pnpm-lock.yaml",
    packages: ["playwright-core"],
  },
]

/**
 * The lock's `packages` map. This runs before any install, so it reads the lock
 * without a YAML library (see pnpm-lock-packages.mjs).
 */
export function parseLock(text) {
  return { packages: Object.fromEntries(lockPackages(text)) }
}

/**
 * Every `<lock>: <name>@<version>` row for the named packages. The lock lists
 * each resolved version once, so a second copy at any depth is a second row.
 */
export function lockEntries(lockPath, lock, packageNames) {
  const rows = []
  for (const key of Object.keys(lock.packages ?? {})) {
    const separator = key.indexOf("@", 1)
    const name = key.slice(0, separator)
    if (packageNames.includes(name)) {
      rows.push({
        lock: lockPath,
        entry: `${name}@${key.slice(separator + 1)}`,
        version: key.slice(separator + 1),
      })
    }
  }
  return rows
}

/** Returns an error message, or null when every entry resolves to one version. */
export function checkPatchrightVersion(readLock) {
  const rows = []
  for (const { path, packages } of LOCKS) {
    const found = lockEntries(path, readLock(path), packages)
    if (found.length === 0) {
      return `${path} has no ${packages.join(" or ")} entry; the check cannot confirm its browser version.`
    }
    rows.push(...found)
  }
  const versions = new Set(rows.map(row => row.version))
  if (versions.size === 1) return null
  const listing = rows
    .map(row => `  ${row.lock}: ${row.entry}`)
    .join("\n")
  return `Patchright and the desktop's bundled Playwright must resolve to one version, so CI tests the Chromium that ships. Found ${[...versions].join(", ")}:\n${listing}`
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)))
  const error = checkPatchrightVersion(path =>
    parseLock(readFileSync(join(root, path), "utf8"))
  )
  if (error) {
    console.error(error)
    process.exit(1)
  }
  console.log("Patchright and the bundled Playwright resolve to one version.")
}
