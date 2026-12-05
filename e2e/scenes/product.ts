// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `--product <worktree>`: run the same worlds against another branch's server and console. The
 * product worktree is only read. A private copy is made beside the tool's outputs (source copied,
 * its dependency folders linked, never written to), and the console and workspace packages are
 * built in the copy. The copy then serves as the code root, as `--code` does.
 *
 * Without the world seams (reference-implementation/test/helpers/world-seams.ts, or the legacy server seam) on that branch, the
 * scene server falls back to the fixture install service (scene-server.ts): worlds start, but the
 * catalogue cannot install, update or uninstall, and the registry dials do nothing.
 */

import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"

export const PRODUCTS_HOME = process.env.SCENE_PRODUCTS_HOME ?? join(homedir(), ".tmp/dc-scenes-products")

export const productBuildDir = (product: string) => join(PRODUCTS_HOME, basename(resolve(product)))

export interface ProductReport {
  readonly product: string
  readonly build: string
  readonly worldSeams: boolean
  /** The product's commit, read from its git files (no git command runs in the product). */
  readonly head: string | null
  readonly builtPackages: readonly string[]
  readonly consoleBuildSeconds: number | null
}

/** Mirror a node_modules folder as links: a link stays a link (so workspace links point into the copy), anything else links to the product. */
function linkModules(from: string, to: string) {
  mkdirSync(to, { recursive: true })
  for (const name of readdirSync(from)) {
    const source = join(from, name)
    const target = join(to, name)
    if (existsSync(target) || (() => { try { lstatSync(target); return true } catch { return false } })()) continue
    const stat = lstatSync(source)
    if (stat.isSymbolicLink()) symlinkSync(readlinkSync(source), target)
    else if (name.startsWith("@") && stat.isDirectory()) linkModules(source, target)
    else symlinkSync(source, target)
  }
}

interface PlatformLimits {
  /** The version the lock records for a source package (a tarball or git dependency); registry packages carry none. */
  readonly version?: string
  /** The lock's `resolution` text: where the package came from. */
  readonly resolution?: string
  readonly os: readonly string[]
  readonly cpu: readonly string[]
  readonly libc: readonly string[]
}

interface LockedEdge {
  readonly name: string
  /** The lock's value: a version with its peer suffix, an alias (`real@1.0.0`), or a `link:`, `file:` or URL source. */
  readonly version: string
  readonly optional: boolean
}

interface LockExpectations {
  /** Importer directory (`.` is the root) to its direct dependencies. */
  readonly importers: Map<string, LockedEdge[]>
  /** Registry and source packages by `name@version`, with the platforms they limit themselves to. */
  readonly packages: Map<string, PlatformLimits>
  /** Each resolved package (peer suffix included) to the packages it needs. */
  readonly snapshots: Map<string, LockedEdge[]>
}

const unquoted = (match: RegExpExecArray) => match[1]?.replaceAll("''", "'") ?? match[2] ?? match[3] ?? ""
/** One list item without one pair of surrounding YAML quotes; doubled single quotes inside single quotes are one. */
const unquotedItem = (item: string) => {
  if (item.length >= 2 && item.startsWith("'") && item.endsWith("'")) return item.slice(1, -1).replaceAll("''", "'")
  if (item.length >= 2 && item.startsWith('"') && item.endsWith('"')) return item.slice(1, -1)
  return item
}
const lockList = (value: string) => value.replace(/^\[|\]$/g, "").split(",").map(item => unquotedItem(item.trim())).filter(Boolean)
const KEY_2 = /^ {2}(?:'((?:[^']|'')+)'|"([^"]+)"|([^\s'"].*?)):(?: \{\})?$/
const KEY_6 = /^ {6}(?:'((?:[^']|'')+)'|"([^"]+)"|([^\s'"].*?)):$/
const KEY_4_8 = /^ {8}version: (?:'((?:[^']|'')+)'|"([^"]+)"|(.+))$/

/**
 * What `pnpm-lock.yaml` says an install must contain: each importer's direct dependencies, every
 * resolved package with the platforms it limits itself to, and what each resolved package needs.
 * Read as text so the scene tool needs no YAML library (this folder installs its own dependencies).
 * Only the project document is read; pnpm writes the pinned pnpm itself as a first document.
 */
export function lockExpectations(lockText: string): LockExpectations {
  const importers = new Map<string, LockedEdge[]>()
  const packages = new Map<string, PlatformLimits>()
  const snapshots = new Map<string, LockedEdge[]>()
  let table: string | null = null
  let edges: LockedEdge[] | null = null
  let limits: { version?: string; resolution?: string; os: string[]; cpu: string[]; libc: string[] } | null = null
  let optionalSection = false
  let dependency: string | null = null
  // CRLF line endings must read the same as LF, or no importer or package would match.
  for (const line of lockText.replace(/\r\n?/g, "\n").split(/^---\s*$/m).at(-1)!.split("\n")) {
    if (/^\S/.test(line)) {
      table = line.slice(0, -1)
      edges = null
      limits = null
      continue
    }
    if (table === "importers" || table === "snapshots") {
      const key = KEY_2.exec(line)
      if (key) {
        edges = []
        ;(table === "importers" ? importers : snapshots).set(unquoted(key), edges)
        optionalSection = false
        dependency = null
        continue
      }
      const section = /^ {4}(dependencies|devDependencies|optionalDependencies):$/.exec(line)
      if (section) {
        optionalSection = section[1] === "optionalDependencies"
        dependency = null
        continue
      }
      if (table === "importers") {
        const name = KEY_6.exec(line)
        if (name) {
          dependency = unquoted(name)
          continue
        }
        const version = KEY_4_8.exec(line)
        if (version && edges && dependency) {
          edges.push({ name: dependency, version: unquoted(version), optional: optionalSection })
          dependency = null
        }
      } else {
        const edge = /^ {6}(?:'((?:[^']|'')+)'|"([^"]+)"|([^\s'":][^:]*)): (?:'((?:[^']|'')+)'|"([^"]+)"|(.+))$/.exec(line)
        if (edge && edges) edges.push({ name: edge[1]?.replaceAll("''", "'") ?? edge[2] ?? edge[3] ?? "", version: edge[4]?.replaceAll("''", "'") ?? edge[5] ?? edge[6] ?? "", optional: optionalSection })
      }
    } else if (table === "packages") {
      const key = KEY_2.exec(line)
      if (key) {
        limits = { os: [], cpu: [], libc: [] }
        packages.set(unquoted(key), limits)
        continue
      }
      const field = /^ {4}(os|cpu|libc): (.+)$/.exec(line)
      if (field && limits) limits[field[1] as "os" | "cpu" | "libc"] = lockList(field[2]!)
      const version = /^ {4}version: (?:'((?:[^']|'')+)'|"([^"]+)"|(.+))$/.exec(line)
      if (version && limits) limits.version = unquoted(version)
      const resolution = /^ {4}resolution: (.+)$/.exec(line)
      if (resolution && limits) limits.resolution = resolution[1]!.trim()
    }
  }
  return { importers, packages, snapshots }
}

const normalisedResolution = (resolution: string | undefined) => {
  const text = resolution?.replace(/\s+/g, " ").trim()
  return text && /^\{.*\}$/.test(text) ? text : undefined
}

/** pnpm's rule for `os`, `cpu` and `libc`: empty allows all, `!x` excludes, otherwise the value must be listed. */
function platformAllows(list: readonly string[], value: string | undefined): boolean {
  if (list.length === 0 || value === undefined) return true
  if (list.includes(`!${value}`)) return false
  const allowed = list.filter(item => !item.startsWith("!"))
  return allowed.length === 0 || allowed.includes(value)
}

interface HostPlatform {
  readonly platform?: string
  readonly arch?: string
  readonly libc?: string
}

function hostPlatform(): HostPlatform {
  const header = process.platform === "linux" ? (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header : undefined
  return { platform: process.platform, arch: process.arch, libc: process.platform === "linux" ? (header?.glibcVersionRuntime ? "glibc" : "musl") : undefined }
}

/**
 * pnpm's rule for a lock reference: it names an aliased package in full (`real@1.0.0`) only when an `@`
 * comes before any `:`. A source address such as `git+ssh://git@host/repo` has its `@` after one, so it
 * is a version of the dependency's own name.
 */
const isAliasReference = (reference: string) => {
  const base = reference.replace(/\(.*$/, "")
  const at = base.indexOf("@")
  const colon = base.indexOf(":")
  return at !== -1 && (colon === -1 || at < colon)
}
/** The snapshot key of an edge: its package with the peer suffix kept. */
const snapshotKey = (edge: LockedEdge) => (isAliasReference(edge.version) ? edge.version : `${edge.name}@${edge.version}`)
/** The package a lock edge points at, as `name@version` (a peer suffix removed, an alias resolved to its real name). */
const packageId = (edge: LockedEdge) => snapshotKey(edge).replace(/\(.*$/, "")

/** Whether `path` is a symlink that resolves to `folder`; a path that cannot be resolved is not. */
const isLinkTo = (path: string, folder: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink() && realpathSync(path) === realpathSync(folder)
  } catch {
    return false
  }
}

const installedVersion = (packageDirectory: string): string | null => {
  try {
    return JSON.parse(readFileSync(join(packageDirectory, "package.json"), "utf8")).version ?? null
  } catch {
    return null
  }
}

/**
 * Where the install and the lock disagree, one line each. Every importer's direct dependency must be
 * linked under that importer's own node_modules at the locked version, and every package reachable from
 * an importer, at any depth, must be in the virtual store at the locked version. An optional edge to a
 * package that limits itself to another platform is not expected (pnpm skips it). Anything the lock
 * names that cannot be located is a problem, so a stale transitive package cannot pass.
 */
export function installProblems(source: string, lockText: string, host: HostPlatform = hostPlatform()): string[] {
  const { importers, packages, snapshots } = lockExpectations(lockText)
  const wanted = (edge: LockedEdge) => {
    if (edge.version.startsWith("link:")) return true
    const limits = packages.get(packageId(edge))
    return !edge.optional || !limits || (platformAllows(limits.os, host.platform) && platformAllows(limits.cpu, host.arch) && platformAllows(limits.libc, host.libc))
  }
  const problems: string[] = []
  const reached = new Set<string>()
  const queue: string[] = []
  const reach = (edge: LockedEdge) => {
    if (edge.version.startsWith("link:") || !wanted(edge)) return
    const key = snapshotKey(edge)
    if (!reached.has(key)) {
      reached.add(key)
      queue.push(key)
    }
  }
  for (const [directory, dependencies] of importers) {
    const importerRoot = join(source, directory)
    if (!existsSync(importerRoot)) {
      problems.push(`${directory} is in the lockfile but not in the checkout`)
      continue
    }
    const label = directory === "." ? "" : `${directory}: `
    for (const edge of dependencies) {
      if (!wanted(edge)) continue
      reach(edge)
      const installed = join(importerRoot, "node_modules", edge.name)
      try {
        lstatSync(installed)
      } catch {
        problems.push(`${label}${edge.name} is not installed`)
        continue
      }
      const linkTarget = /^link:(.+)$/.exec(edge.version)?.[1]
      if (linkTarget !== undefined) {
        // A workspace link must still be a link to that folder, not a copy left from an earlier install.
        if (!isLinkTo(installed, resolve(importerRoot, linkTarget))) problems.push(`${label}${edge.name} is not a link to ${linkTarget}`)
        continue
      }
      // A registry version is in the lock's value; a tarball or git source records its version in the package table.
      const version = /^\d[^()]*|(?<=@)\d[^()]*$/.exec(edge.version.replace(/\(.*$/, ""))?.[0] ?? packages.get(packageId(edge))?.version
      if (version === undefined) problems.push(`${label}${edge.name} is locked from ${edge.version}, whose installed copy cannot be checked: the lockfile records no version for it`)
      else if (installedVersion(installed) !== version) problems.push(`${label}${edge.name} is ${installedVersion(installed) ?? "unreadable"} but the lockfile wants ${version}`)
    }
  }
  for (let key = queue.pop(); key !== undefined; key = queue.pop()) for (const edge of snapshots.get(key) ?? []) reach(edge)
  const store = join(source, "node_modules", ".pnpm")
  const stored = existsSync(store) ? readdirSync(store) : []
  // pnpm leaves a copy of the lock it installed from beside the store. For a source package it is the
  // proof of which commit or file was installed: the same version number can come from another address.
  const installedLockFile = join(store, "lock.yaml")
  const installedLock = existsSync(installedLockFile) ? lockExpectations(readFileSync(installedLockFile, "utf8")).packages : null
  const seen = new Set<string>()
  for (const key of reached) {
    const id = key.replace(/\(.*$/, "")
    const at = id.indexOf("@", 1)
    const name = id.slice(0, at)
    const version = id.slice(at + 1)
    if (seen.has(id)) continue
    seen.add(id)
    if (/^\d/.test(version)) {
      const prefix = `${name.replace("/", "+")}@${version}`
      const located = stored.filter(entry => entry === prefix || entry.startsWith(`${prefix}_`)).some(entry => installedVersion(join(store, entry, "node_modules", name)) === version)
      if (!located) problems.push(`${id} is in the lockfile but not in the install`)
      continue
    }
    // A tarball or git source: the store folder name is pnpm's escape of its address, so find it by
    // package name and compare the installed version with the one the lock records for that source.
    const lockedVersion = packages.get(id)?.version
    if (lockedVersion === undefined) {
      problems.push(`${id} is locked from a source whose installed copy cannot be checked: the lockfile records no version for it`)
      continue
    }
    if (installedLock === null) {
      problems.push(`${id} is locked from a source whose installed copy cannot be verified: node_modules/.pnpm/lock.yaml is missing`)
      continue
    }
    const installedFrom = installedLock.get(id)
    if (installedFrom === undefined) {
      problems.push(`${id} is not in the installed lock (node_modules/.pnpm/lock.yaml)`)
      continue
    }
    // The resolution says where the package came from. If either side has none the reader can use, the
    // comparison would be undefined === undefined, so a missing or unparsed one fails instead.
    const wantedResolution = normalisedResolution(packages.get(id)?.resolution)
    const installedResolution = normalisedResolution(installedFrom.resolution)
    if (wantedResolution === undefined || installedResolution === undefined) {
      problems.push(`${id} has no readable resolution in ${wantedResolution === undefined ? "the lockfile" : "node_modules/.pnpm/lock.yaml"}, so where it was installed from cannot be compared`)
      continue
    }
    if (installedResolution !== wantedResolution) {
      problems.push(`${id} was installed from a different source than the lockfile names`)
      continue
    }
    // This source's own store folders. pnpm names a folder after the key with `/ : # ...` turned into `+`
    // and, when that is long, keeps only its first 87 characters before a hash; so the first 80 identify
    // the source, and a registry copy or another address for the same name and version is not a match.
    const sourcePrefix = id.replace(/[\\/:*?"<>|#]/g, "+").slice(0, 80)
    const copies = stored.filter(entry => entry.startsWith(sourcePrefix)).filter(entry => installedVersion(join(store, entry, "node_modules", name)) === lockedVersion)
    if (copies.length === 0) problems.push(`${id} is in the lockfile but not in the install`)
    else if (copies.length > 1) problems.push(`${id} has more than one store folder at ${lockedVersion}: ${copies.join(" and ")}`)
  }
  return problems
}

/**
 * The product's installed packages may lag its lockfile (installed before the last lock change).
 * No package manager runs here, so any difference between the lock and the install is an error
 * naming the packages: the build never runs on dependencies the branch did not lock. Install the
 * product's dependencies first (`pnpm install --frozen-lockfile` in the product).
 */
export function assertInstalledMatchesLock(source: string): void {
  const lockFile = join(source, "pnpm-lock.yaml")
  if (!existsSync(lockFile)) return
  const problems = installProblems(source, readFileSync(lockFile, "utf8"))
  if (problems.length === 0) return
  const shown = problems.slice(0, 10).join("\n")
  const more = problems.length > 10 ? `\n...and ${problems.length - 10} more` : ""
  throw new Error(`The installed dependencies do not match the lockfile:\n${shown}${more}\nInstall the product's dependencies first (pnpm install --frozen-lockfile in the product).`)
}

/** A worktree's HEAD commit from its files: `.git` (a file naming the gitdir, or the dir), HEAD, the ref or packed-refs. */
export function headOf(worktree: string): string | null {
  try {
    const dotGit = join(worktree, ".git")
    const gitDir = lstatSync(dotGit).isDirectory() ? dotGit : resolve(worktree, readFileSync(dotGit, "utf8").replace(/^gitdir:\s*/, "").trim())
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim()
    if (!head.startsWith("ref: ")) return head
    const ref = head.slice(5)
    const common = existsSync(join(gitDir, "commondir")) ? resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim()) : gitDir
    for (const dir of [gitDir, common]) if (existsSync(join(dir, ref))) return readFileSync(join(dir, ref), "utf8").trim()
    const packed = readFileSync(join(common, "packed-refs"), "utf8").split("\n").find(line => line.endsWith(` ${ref}`))
    return packed?.split(" ")[0] ?? null
  } catch {
    return null
  }
}

const WORKSPACE_DIST = [
  "packages/connector-protocol",
  "packages/collector-runtime",
  "reference-implementation/vendor/read-core",
  "reference-implementation/vendor/cli",
  "reference-implementation/vendor/mcp-server",
]

export function prepareProduct(product: string, log: (line: string) => void, rebuild = false): ProductReport {
  const source = resolve(product)
  if (!existsSync(join(source, "apps/console"))) throw new Error(`${source} is not a checkout of this repository (no apps/console)`)
  const build = productBuildDir(source)
  mkdirSync(build, { recursive: true })
  log(`copying ${source} -> ${build}`)
  // Read the product; write only the copy. Build outputs and dependency folders are not copied.
  execFileSync("rsync", ["-a", "--delete", "--exclude=.git", "--exclude=node_modules", "--exclude=.next", "--exclude=src-tauri/target", "--exclude=e2e/scenes", "--exclude=/product.json", "--exclude=/console-build.log", `${source}/`, `${build}/`])
  for (const dir of ["node_modules", "reference-implementation/node_modules", "apps/console/node_modules", "e2e/node_modules"]) {
    if (existsSync(join(source, dir))) {
      if (rebuild) rmSync(join(build, dir), { force: true, recursive: true })
      linkModules(join(source, dir), join(build, dir))
    }
  }
  assertInstalledMatchesLock(source)
  const builtPackages: string[] = []
  for (const dir of WORKSPACE_DIST) {
    if (!existsSync(join(build, dir)) || existsSync(join(build, dir, "dist"))) continue
    const result = spawnSync("pnpm", ["run", "build"], { cwd: join(build, dir), encoding: "utf8" })
    if (result.status !== 0) throw new Error(`Building ${dir} in the copy failed: ${(result.stderr || result.stdout).slice(-600)}`)
    builtPackages.push(dir)
  }
  let consoleBuildSeconds: number | null = null
  // A build of another commit of the product is stale (its source in the copy has just changed).
  const builtFrom = existsSync(join(build, "product.json")) ? (JSON.parse(readFileSync(join(build, "product.json"), "utf8")) as { head?: string | null }).head : undefined
  if (rebuild || builtFrom !== headOf(source) || !existsSync(join(build, "apps/console/.next/BUILD_ID"))) {
    log("building the console in the copy")
    const started = Date.now()
    const result = spawnSync(process.execPath, [join(build, "apps/console/node_modules/next/dist/bin/next"), "build", "--webpack"], {
      cwd: join(build, "apps/console"),
      encoding: "utf8",
      env: { HOME: process.env.HOME, NEXT_TELEMETRY_DISABLED: "1", PATH: process.env.PATH },
      maxBuffer: 64 << 20,
    })
    writeFileSync(join(build, "console-build.log"), `${result.stdout ?? ""}\n${result.stderr ?? ""}`)
    if (result.status !== 0) throw new Error(`The console build failed in the copy; see ${join(build, "console-build.log")}`)
    consoleBuildSeconds = Math.round((Date.now() - started) / 1000)
  }
  const report: ProductReport = { build, builtPackages, consoleBuildSeconds, head: headOf(source), product: source, worldSeams: (existsSync(join(build, "reference-implementation/test/helpers/world-seams.ts")) || existsSync(join(build, "reference-implementation/server/world-seams.ts"))) }
  writeFileSync(join(build, "product.json"), `${JSON.stringify(report, null, 2)}\n`)
  return report
}
