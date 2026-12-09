// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The four coverage gates `scenes states` reports (exit 1 on a gap):
 *
 * - routes: every `page.tsx` under apps/console/src/app is photographed by a scene or a world,
 *   or has `{ none: why }` in `routesWithoutScene` (coverage.ts). Computed from the scenes'
 *   page paths, never a hand list of scenes per route.
 * - types: the typed tables in coverage.ts (a member with `none` is a gap).
 * - kinds: every connector kind (world/kinds.ts) is a source in `one-of-each-kind`, and that
 *   world shows every page that lists or configures connectors.
 * - faults: the generated fault table (`scenes faults`) exists and names only real scenes.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import type { Scene } from "./scene-types.ts"
import { faultValues } from "./faults.ts"
import type { DialName } from "./world/dials.ts"
import { kindsOf } from "./world/kinds.ts"
import { readShippedManifests } from "./world/registry.ts"
import { oneOfEachKind, WORLD_PAGES } from "./world/worlds.ts"

const APP = "apps/console/src/app"

/** Route patterns of every console page, e.g. "/sources/[connector]" (route groups dropped). */
export function consoleRoutes(codeRoot: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (name === "page.tsx") {
        const segments = path.slice(join(codeRoot, APP).length + 1).split("/").slice(0, -1).filter(segment => !/^\(.*\)$/.test(segment))
        out.push(`/${segments.join("/")}`)
      }
    }
  }
  walk(join(codeRoot, APP))
  return out.sort()
}

/** Does a scene page path (with `{…}` placeholders and a query) land on this route? */
export function pathMatchesRoute(path: string, route: string): boolean {
  const concrete = path.split(/[?#]/)[0]!.replace(/\{[^}]+\}/g, "x")
  const pattern = new RegExp(`^${route.replace(/\[[^\]]+\]/g, "[^/]+")}$`)
  return pattern.test(concrete)
}

export interface RouteRow {
  readonly route: string
  readonly scenes: readonly string[]
  readonly none?: string
}

export function routeGate(codeRoot: string, scenes: readonly Scene[], without: Readonly<Record<string, { none: string }>>) {
  const routes = consoleRoutes(codeRoot)
  const rows: RouteRow[] = routes.map(route => {
    const showing = scenes.filter(scene => scene.pages.some(page => pathMatchesRoute(page.path, route))).map(scene => scene.id)
    return { route, scenes: showing, ...(without[route] ? { none: without[route].none } : {}) }
  })
  const stale = Object.keys(without).filter(route => !routes.includes(route))
  const shownAnyway = rows.filter(row => row.none && row.scenes.length).map(row => row.route)
  return { gaps: rows.filter(row => row.scenes.length === 0), rows, shownAnyway, stale }
}

/** Pages that list or configure connectors: each must show every kind. */
export const KIND_PAGES = ["/data-sources", "/data-sources/add", "/settings/data-source-updates"] as const

export function kindGate(codeRoot: string) {
  const manifests = readShippedManifests(codeRoot)
  const kinds = kindsOf(manifests)
  const world = oneOfEachKind(codeRoot)
  const connected = new Set(world.steps.flatMap(step => ("connect" in step ? [step.connect] : [])))
  const missingKinds = kinds.filter(kind => !kind.connectors.some(name => connected.has(name))).map(kind => kind.id)
  const missingPages = KIND_PAGES.filter(page => !WORLD_PAGES.some(shown => shown.path === page))
  return { kinds: kinds.length, missingKinds, missingPages, pages: KIND_PAGES.length }
}

export const FAULTS_FILE = "e2e/scenes/generated/faults.json"

export interface FaultVariant {
  readonly id: string
  readonly scene: string
  readonly page: string
  readonly dependency: string
  readonly dial: string
}

export interface FaultTable {
  readonly generatedAt: string
  /** Every scene and page the generating run photographed: the table covers exactly these. */
  readonly inventory?: readonly { readonly scene: string; readonly pages: readonly string[] }[]
  readonly variants: readonly FaultVariant[]
}

export function readFaults(codeRoot: string): FaultTable | null {
  const file = join(codeRoot, FAULTS_FILE)
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null
}

/**
 * The fault table is a gap unless it was made from every current scene and page, holds at least one
 * variant, and each variant names a real scene, one of its pages, a live dial and a failing value,
 * with both values (down and slow) where the dial has them. It covers dependencies a page touches
 * while it loads; dependencies an action touches are not discovered yet.
 */
export function faultGate(codeRoot: string, scenes: readonly Scene[]) {
  const table = readFaults(codeRoot)
  const problems: string[] = []
  if (!table) return { missing: true, problems: ["no table: run scenes faults"], variants: 0 }
  if (table.variants.length === 0) problems.push("the table has no variants")
  if (!table.inventory) problems.push("the table has no inventory of what it was made from: run scenes faults again")
  const byId = new Map(scenes.map(scene => [scene.id, scene]))
  for (const scene of scenes) {
    const made = table.inventory?.find(item => item.scene === scene.id)
    const missing = scene.pages.filter(page => !made?.pages.includes(page.path))
    if (table.inventory && missing.length) problems.push(`${scene.id}: pages not in the table's inventory (${missing.map(page => page.path).join(", ")}); run scenes faults again`)
  }
  for (const variant of table.variants) {
    const scene = byId.get(variant.scene)
    if (!scene) problems.push(`${variant.id}: no scene ${variant.scene}`)
    else if (!scene.pages.some(page => page.path === variant.page)) problems.push(`${variant.id}: ${variant.scene} has no page ${variant.page}`)
    const values = faultValues(variant.dependency as DialName)
    if (!values.includes(variant.dial)) problems.push(`${variant.id}: ${variant.dependency}=${variant.dial} is not a failing value of a live dial`)
    for (const value of values)
      if (!table.variants.some(other => other.scene === variant.scene && other.page === variant.page && other.dependency === variant.dependency && other.dial === value))
        problems.push(`${variant.id}: no ${variant.dependency}=${value} pair`)
  }
  return { missing: false, problems: [...new Set(problems)], variants: table.variants.length }
}
