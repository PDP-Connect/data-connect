// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Generated worlds. A world is a scene made from the real catalogue instead of by
 * hand, so it grows when the catalogue does:
 *
 * - `one-of-each-kind`: one source for each connector kind (world/kinds.ts), each
 *   installed one version behind the published one; one more source whose connector
 *   is up to date; one connector installed with no source (the one Settings offers
 *   to uninstall).
 * - `household`: the shape of a real household, read from a JSON file
 *   (`--shape <file>`; an invented example is world/shapes/household-example.json).
 *   Shapes of a real person's instance stay outside the repository.
 *
 * Every world shows the same pages: the Settings pages and the lists that show
 * connectors.
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Scene, ScenePage, SceneStep, Script } from "../scene-types.ts"
import { DialError, parseDial } from "./dials.ts"
import { kindsOf } from "./kinds.ts"
import { type Manifest, readShippedManifests } from "./registry.ts"

export const WORLD_IDS = ["one-of-each-kind", "household"] as const
export type WorldId = (typeof WORLD_IDS)[number]

/** The pages every world shows: where connectors are listed, configured or updated. */
export const WORLD_PAGES: readonly ScenePage[] = [
  { expect: "Settings", name: "settings", path: "/settings" },
  { expect: "Data source updates", name: "packages", path: "/settings/data-source-updates" },
  { expect: "Sign-in apps for data sources", name: "sign-in-apps", path: "/server-checks/sign-in-apps-for-data-sources" },
  { expect: "Password", name: "sign-in", path: "/settings/password-and-sign-in" },
  { expect: "Storage", name: "server", path: "/server-checks" },
  { expect: "Data sources", name: "sources", path: "/data-sources" },
  { expect: "Add a data source", name: "add", path: "/data-sources/add" },
]

/** One version behind `version`, as a release before it would be numbered. */
export function olderVersion(version: string): string {
  const [major = 0, minor = 0, patch = 0] = version.split(/[.-]/).map(part => Number.parseInt(part, 10) || 0)
  if (patch > 0) return `${major}.${minor}.${patch - 1}`
  if (minor > 0) return `${major}.${minor - 1}.99`
  return major > 0 ? `${major - 1}.99.99` : "0.0.0"
}

const ok: Script | "auto" = "auto"

function connect(name: string, as: string, manifest: Manifest, first: Script | "auto" = ok): SceneStep {
  return { as, connect: name, displayName: undefined, first, ...(manifest.setup?.modality === "static_secret" ? { fields: { account_email: `${as}@example.com`, email: `${as}@example.com`, username: as } } : {}) }
}

export function oneOfEachKind(codeRoot: string): Scene {
  const manifests = readShippedManifests(codeRoot)
  const kinds = kindsOf(manifests)
  const picked = kinds.map(kind => kind.connectors[0]!)
  const spare = kinds.flatMap(kind => kind.connectors.slice(1))
  // One more source whose connector is up to date, and one connector installed with no source.
  const upToDate = spare.find(name => manifests.get(name)?.setup?.modality === "static_secret") ?? spare[0]!
  const unused = spare.find(name => name !== upToDate)!
  const catalog = [
    ...picked.map(name => ({ available: String(manifests.get(name)!.version), connector: name, installed: olderVersion(String(manifests.get(name)!.version)) })),
    { available: String(manifests.get(upToDate)!.version), connector: upToDate, installed: String(manifests.get(upToDate)!.version) },
    { available: String(manifests.get(unused)!.version), connector: unused, installed: String(manifests.get(unused)!.version) },
  ]
  return {
    id: "one-of-each-kind",
    pages: WORLD_PAGES,
    steps: [
      { catalog },
      ...[...picked, upToDate].map((name, index) => connect(name, `k${index + 1}`, manifests.get(name)!)),
    ],
    title: `One source of each of the ${kinds.length} connector kinds, one behind the published version; ${upToDate} up to date; ${unused} installed and unused`,
  }
}

export interface HouseholdShape {
  /** Free text: where the shape came from. */
  readonly note?: string
  readonly dials?: Readonly<Record<string, string>>
  readonly sources: readonly {
    readonly connector: string
    /** "older": one version behind the published one (default); "current": up to date. */
    readonly version?: "older" | "current"
    /** How its last sync ended. Default "ok". */
    readonly lastSync?: "ok" | "failed" | "none"
    readonly displayName?: string
  }[]
  /** Connectors installed with no source. */
  readonly unusedConnectors?: readonly string[]
}

export function household(codeRoot: string, shapeFile: string): Scene {
  if (!existsSync(shapeFile)) throw new DialError(`No shape file at ${shapeFile}`)
  const shape = JSON.parse(readFileSync(shapeFile, "utf8")) as HouseholdShape
  const manifests = readShippedManifests(codeRoot)
  const missing = [...shape.sources.map(source => source.connector), ...(shape.unusedConnectors ?? [])].filter(name => !manifests.has(name))
  if (missing.length) throw new DialError(`The shape names connectors the catalogue does not have: ${missing.join(", ")}`)
  for (const [name, value] of Object.entries(shape.dials ?? {})) parseDial(`${name}=${value}`)
  const installed = new Map<string, string>()
  for (const source of shape.sources) {
    const version = String(manifests.get(source.connector)!.version)
    installed.set(source.connector, source.version === "current" ? version : (installed.get(source.connector) ?? olderVersion(version)))
  }
  for (const name of shape.unusedConnectors ?? []) installed.set(name, String(manifests.get(name)!.version))
  const failed: Script = { messages: [{ error: { code: "upstream_unavailable", message: "The service answered 503", retryable: true }, records_emitted: 0, status: "failed", type: "DONE" } as never] }
  return {
    dials: shape.dials,
    id: "household",
    pages: WORLD_PAGES,
    steps: [
      { catalog: [...installed].map(([connector, version]) => ({ available: String(manifests.get(connector)!.version), connector, installed: version })) },
      ...shape.sources.map((source, index) =>
        source.lastSync === "none"
          ? ({ as: `h${index + 1}`, draft: source.connector, displayName: source.displayName } as SceneStep)
          : connect(source.connector, `h${index + 1}`, manifests.get(source.connector)!, source.lastSync === "failed" ? failed : ok)
      ),
    ],
    title: `A household: ${shape.sources.length} sources${shape.note ? ` (${shape.note})` : ""}`,
  }
}

export const EXAMPLE_SHAPE = join(import.meta.dirname, "shapes/household-example.json")

export function worldScene(id: string, codeRoot: string, shapeFile?: string): Scene | null {
  if (id === "one-of-each-kind") return oneOfEachKind(codeRoot)
  if (id === "household") return household(codeRoot, shapeFile ?? EXAMPLE_SHAPE)
  return null
}
