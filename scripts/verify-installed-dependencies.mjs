// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Decides whether the installer build may reuse a restored set of installed
// dependency trees instead of running `npm ci`. The cache key already names
// the lockfiles, the Node version and the platform; this check covers what the
// key cannot see: a tree that restored incompletely, workspace links that came
// back as copies, a stale tree whose installed versions differ from the
// lockfile, a file lost since the tree was saved (such as a native binary an
// install step fetched or compiled), and a SQLite addon that does not load.
//
// Fail open: any doubt prints `valid=false`, deletes the restored trees, and
// the workflow runs the full install. The script exits 0 either way.
import { spawnSync } from "node:child_process"
import {
  appendFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { isMainModule } from "./is-main-module.js"

// Directories whose `npm ci` the installer build skips on a cache hit.
export const INSTALLED_TREES = [
  ".",
  "playwright-runner",
  "personal-server",
  "pdpp-runtime",
]
// Everything those installs leave outside the workspace's build outputs, and so
// everything the workflow caches and this script deletes on a bad restore. The
// workspace packages that npm cannot hoist keep their own node_modules; a tree
// restored without them is incomplete, which the check below reports.
export const CACHED_PATHS = [
  "node_modules",
  "playwright-runner/node_modules",
  "personal-server/node_modules",
  "pdpp-runtime/node_modules",
  "pdpp-runtime/.install-stamp",
  "packages/local-collector/node_modules",
  "reference-implementation/node_modules",
  "apps/console/node_modules",
]

const SMOKE_SOURCE = `
const { createRequire } = require("node:module")
const { join } = require("node:path")
const dir = process.argv[1]
const load = createRequire(join(dir, "package.json"))
const Database = load(dir)
const db = new Database(":memory:")
db.prepare("select 1").get()
db.close()
`

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"))
}

function smokeNativeAddon(dir) {
  const result = spawnSync(process.execPath, ["-e", SMOKE_SOURCE, dir], {
    encoding: "utf8",
    timeout: 60_000,
  })
  if (result.status === 0) return null
  const detail = (result.stderr || result.error?.message || "")
    .trim()
    .split("\n")[0]
  return `native addon does not load: ${dir}: ${detail}`
}

// Returns why one restored tree cannot be reused, or null when it can.
export function treeProblem(root, tree, { smoke = smokeNativeAddon } = {}) {
  const treeRoot = join(root, tree)
  const label = tree === "." ? "root" : tree
  const lockPath = join(treeRoot, "package-lock.json")
  const hiddenPath = join(treeRoot, "node_modules", ".package-lock.json")
  if (!existsSync(lockPath)) return `${label}: package-lock.json is missing`
  if (!existsSync(hiddenPath)) {
    return `${label}: node_modules/.package-lock.json is missing`
  }
  let lock
  let hidden
  try {
    lock = readJson(lockPath).packages ?? {}
    hidden = readJson(hiddenPath).packages ?? {}
  } catch (error) {
    return `${label}: cannot read lockfile: ${error.message}`
  }

  // A workspace package must be a link to its directory, not a copy of it.
  for (const [path, entry] of Object.entries(lock)) {
    if (!entry.link) continue
    const link = join(treeRoot, path)
    const target = join(treeRoot, entry.resolved)
    try {
      if (realpathSync(link) !== realpathSync(target)) {
        return `${label}: ${path} does not resolve to ${entry.resolved}`
      }
    } catch {
      return `${label}: ${path} is missing or does not resolve to ${entry.resolved}`
    }
  }

  // Every package npm recorded as installed must be on disk at the version the
  // lockfile asks for.
  const addons = []
  for (const [path, entry] of Object.entries(hidden)) {
    if (entry.link || !path.includes("node_modules/")) continue
    const manifest = join(treeRoot, path, "package.json")
    if (!existsSync(manifest)) return `${label}: ${path} is missing`
    let installed
    try {
      installed = readJson(manifest)
    } catch (error) {
      return `${label}: ${path}/package.json is unreadable: ${error.message}`
    }
    const expected = lock[path]?.version ?? entry.version
    if (expected !== undefined && installed.version !== expected) {
      return `${label}: ${path} is ${installed.version}, the lockfile has ${expected}`
    }
    if (/^better-sqlite3(-multiple-ciphers)?$/.test(installed.name ?? "")) {
      addons.push(join(treeRoot, path))
    }
  }
  for (const dir of addons) {
    const problem = smoke(dir)
    if (problem) return `${label}: ${problem}`
  }
  return null
}

// The save step writes this list of every cached file and its size, so a
// restore can show it lost nothing: install steps fetch or compile files (native
// binaries, for example) that no lockfile or manifest names.
export const INSTALLED_FILES = "node_modules/.installed-files.json"

// Every file under the cached paths, with its size; links are not followed.
export function listInstalledFiles(root, paths = cachePaths(root)) {
  const files = {}
  const visit = path => {
    let stat
    try {
      stat = lstatSync(join(root, path))
    } catch {
      return
    }
    if (stat.isSymbolicLink()) files[path] = "link"
    else if (stat.isDirectory()) {
      for (const name of readdirSync(join(root, path))) visit(`${path}/${name}`)
    } else files[path] = stat.size
  }
  for (const path of paths) visit(path)
  delete files[INSTALLED_FILES]
  return files
}

export function writeInstalledFiles(root, paths = cachePaths(root)) {
  const files = listInstalledFiles(root, paths)
  writeFileSync(join(root, INSTALLED_FILES), JSON.stringify(files))
  return files
}

// Returns the first file the save listed that is gone or changed, or null.
export function installedFilesProblem(root, paths = cachePaths(root)) {
  const listPath = join(root, INSTALLED_FILES)
  if (!existsSync(listPath)) return `${INSTALLED_FILES} is missing`
  const saved = readJson(listPath)
  const current = listInstalledFiles(root, paths)
  for (const [path, entry] of Object.entries(saved)) {
    if (!(path in current)) return `${path} is missing`
    if (current[path] !== entry) return `${path} changed since it was saved`
  }
  return null
}

export function verifyInstalledTrees(root, options = {}) {
  const trees = options.trees ?? INSTALLED_TREES
  for (const tree of trees) {
    try {
      const problem = treeProblem(root, tree, options)
      if (problem) return { valid: false, reason: problem }
    } catch (error) {
      return { valid: false, reason: `${tree}: ${error.message}` }
    }
  }
  const problem = installedFilesProblem(root, options.paths)
  if (problem) return { valid: false, reason: problem }
  return { valid: true, reason: "" }
}

// The connector directories `postinstall` installs from connectors/lock.json.
// They are untracked, so a restored copy never overlays a tracked file, and
// `postinstall` checks them against the lock and reinstalls any that differ.
export function connectorPaths(root) {
  const { connectors } = readJson(join(root, "connectors", "lock.json"))
  const paths = new Set()
  for (const entry of connectors) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(entry.connectorId)) {
      throw new Error(
        `Invalid connector id in connectors/lock.json: ${entry.connectorId}`
      )
    }
    if (entry.artifactKind === "pdpp-collection-profile") {
      paths.add(`connectors/collection-profiles/${entry.connectorId}`)
      continue
    }
    const company = entry.sourceFiles?.metadata?.split("/")[0]
    if (!company || !/^[a-z0-9][a-z0-9-]*$/.test(company)) {
      throw new Error(
        `Missing connector source directory for ${entry.connectorId}`
      )
    }
    paths.add(`connectors/${company}`)
  }
  return [...paths].sort()
}

// Every path the workflow restores and saves. A lockfile it cannot read costs
// the connector directories, not the whole cache: postinstall installs them.
export function cachePaths(root) {
  try {
    return [...CACHED_PATHS, ...connectorPaths(root)]
  } catch {
    return [...CACHED_PATHS]
  }
}

export function discardInstalledTrees(root, paths = cachePaths(root)) {
  for (const path of paths) {
    rmSync(join(root, path), { recursive: true, force: true })
  }
}

export function runVerifyInstalledDependencies({
  root = dirname(dirname(fileURLToPath(import.meta.url))),
  env = process.env,
  log = console.log,
  ...options
} = {}) {
  let result
  try {
    result = verifyInstalledTrees(root, options)
  } catch (error) {
    result = { valid: false, reason: error.message }
  }
  if (result.valid) {
    log("Restored dependency trees match their lockfiles; skipping npm ci.")
  } else {
    log(
      `::warning::Restored dependency trees are not reusable (${result.reason}); running the full install.`
    )
    try {
      discardInstalledTrees(root, options.paths)
    } catch (error) {
      log(`::warning::Could not remove the restored trees: ${error.message}`)
    }
  }
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `valid=${result.valid}\n`)
  }
  return result
}

// `--print-cache-paths` names the paths to restore and save, one per line,
// as the `paths` step output. Without it the script verifies a restored tree.
export function printCachePaths({
  root = dirname(dirname(fileURLToPath(import.meta.url))),
  env = process.env,
  log = console.log,
} = {}) {
  const paths = cachePaths(root)
  log(paths.join("\n"))
  if (env.GITHUB_OUTPUT) {
    appendFileSync(
      env.GITHUB_OUTPUT,
      `paths<<PATHS\n${paths.join("\n")}\nPATHS\n`
    )
  }
  return paths
}

if (isMainModule(import.meta.url, process.argv[1])) {
  if (process.argv.includes("--print-cache-paths")) {
    printCachePaths()
  } else if (process.argv.includes("--discard")) {
    discardInstalledTrees(dirname(dirname(fileURLToPath(import.meta.url))))
    console.log("Removed anything a failed restore left in the cached paths.")
  } else if (process.argv.includes("--write-installed-files")) {
    const root = dirname(dirname(fileURLToPath(import.meta.url)))
    const files = writeInstalledFiles(root)
    console.log(`Listed ${Object.keys(files).length} installed files.`)
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, "written=true\n")
    }
  } else {
    runVerifyInstalledDependencies()
  }
}
