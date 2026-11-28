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
  const concrete = path.split("?")[0]!.replace(/\{[^}]+\}/g, "x")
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
export const KIND_PAGES = ["/sources", "/sources/add", "/settings/packages"] as const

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

export function readFaults(codeRoot: string): { readonly generatedAt: string; readonly variants: readonly FaultVariant[] } | null {
  const file = join(codeRoot, FAULTS_FILE)
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null
}

export function faultGate(codeRoot: string, sceneIds: ReadonlySet<string>) {
  const table = readFaults(codeRoot)
  if (!table) return { missing: true, unknownScenes: [] as string[], variants: 0 }
  return { missing: false, unknownScenes: table.variants.map(variant => variant.scene).filter(id => !sceneIds.has(id)), variants: table.variants.length }
}
