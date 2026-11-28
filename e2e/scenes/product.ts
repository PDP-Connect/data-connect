// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `--product <worktree>`: run the same worlds against another branch's server and console. The
 * product worktree is only read. A private copy is made beside the tool's outputs (source copied,
 * its dependency folders linked, never written to), and the console and workspace packages are
 * built in the copy. The copy then serves as the code root, as `--code` does.
 *
 * Without the world seams (reference-implementation/server/world-seams.ts) on that branch, the
 * scene server falls back to the fixture install service (scene-server.ts): worlds start, but the
 * catalogue cannot install, update or uninstall, and the registry dials do nothing.
 */

import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"

export const PRODUCTS_HOME = process.env.SCENE_PRODUCTS_HOME ?? join(homedir(), ".tmp/dc-scenes-products")

export const productBuildDir = (product: string) => join(PRODUCTS_HOME, basename(resolve(product)))

export interface ProductReport {
  readonly product: string
  readonly build: string
  readonly worldSeams: boolean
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
  execFileSync("rsync", ["-a", "--delete", "--exclude=.git", "--exclude=node_modules", "--exclude=.next", "--exclude=src-tauri/target", "--exclude=e2e/scenes", `${source}/`, `${build}/`])
  for (const dir of ["node_modules", "reference-implementation/node_modules", "apps/console/node_modules", "e2e/node_modules"]) {
    if (existsSync(join(source, dir))) {
      if (rebuild) rmSync(join(build, dir), { force: true, recursive: true })
      linkModules(join(source, dir), join(build, dir))
    }
  }
  const builtPackages: string[] = []
  for (const dir of WORKSPACE_DIST) {
    if (!existsSync(join(build, dir)) || existsSync(join(build, dir, "dist"))) continue
    const result = spawnSync("npm", ["run", "build"], { cwd: join(build, dir), encoding: "utf8" })
    if (result.status !== 0) throw new Error(`Building ${dir} in the copy failed: ${(result.stderr || result.stdout).slice(-600)}`)
    builtPackages.push(dir)
  }
  let consoleBuildSeconds: number | null = null
  if (rebuild || !existsSync(join(build, "apps/console/.next/BUILD_ID"))) {
    log("building the console in the copy")
    const started = Date.now()
    const result = spawnSync(process.execPath, [join(build, "node_modules/next/dist/bin/next"), "build", "--webpack"], {
      cwd: join(build, "apps/console"),
      encoding: "utf8",
      env: { HOME: process.env.HOME, NEXT_TELEMETRY_DISABLED: "1", PATH: process.env.PATH },
      maxBuffer: 64 << 20,
    })
    writeFileSync(join(build, "console-build.log"), `${result.stdout ?? ""}\n${result.stderr ?? ""}`)
    if (result.status !== 0) throw new Error(`The console build failed in the copy; see ${join(build, "console-build.log")}`)
    consoleBuildSeconds = Math.round((Date.now() - started) / 1000)
  }
  const report: ProductReport = { build, builtPackages, consoleBuildSeconds, product: source, worldSeams: existsSync(join(build, "reference-implementation/server/world-seams.ts")) }
  writeFileSync(join(build, "product.json"), `${JSON.stringify(report, null, 2)}\n`)
  return report
}
