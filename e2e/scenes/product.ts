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
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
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

/**
 * The root importer's direct dependencies and the exact version `pnpm-lock.yaml` records for each,
 * read as text so the scene tool needs no YAML library (this folder installs its own dependencies).
 * Workspace links, tarballs and git sources are left out: they have no registry version to compare.
 */
export function lockedDirectVersions(lockText: string): Map<string, string> {
  const versions = new Map<string, string>()
  const lines = lockText.split("\n")
  const start = lines.findIndex(line => line === "  .:")
  if (start < 0) return versions
  let name: string | null = null
  for (const line of lines.slice(start + 1)) {
    if (/^ {0,2}\S/.test(line)) break
    const dependency = /^ {6}(?:'([^']+)'|"([^"]+)"|([^\s'":][^:]*)):$/.exec(line)
    if (dependency) {
      name = dependency[1] ?? dependency[2] ?? dependency[3] ?? null
      continue
    }
    const version = /^ {8}version: (.+)$/.exec(line)
    if (version && name) {
      const exact = version[1]!.replace(/\(.*$/, "")
      if (/^\d/.test(exact)) versions.set(name, exact)
      name = null
    }
  }
  return versions
}

/**
 * The product's installed packages may lag its lockfile (installed before the last lock change).
 * No package manager runs here, so a direct dependency whose installed version differs from the
 * lock is an error naming the package: the build never runs on dependencies the branch did not
 * lock. Install the product's dependencies first (`pnpm install --frozen-lockfile` in the product).
 */
function assertInstalledMatchesLock(source: string): void {
  const lockFile = join(source, "pnpm-lock.yaml")
  if (!existsSync(lockFile)) return
  for (const [name, locked] of lockedDirectVersions(readFileSync(lockFile, "utf8"))) {
    const installed = join(source, "node_modules", name, "package.json")
    if (!existsSync(installed)) continue
    const version = JSON.parse(readFileSync(installed, "utf8")).version
    if (version !== locked) throw new Error(`${name} is ${version} but the lockfile wants ${locked}. Install the product's dependencies first.`)
  }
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
