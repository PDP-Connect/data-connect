// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The world's connector registry: a stand-in for ghcr.io one level below the
 * install service. The server's real install service runs (catalog checks,
 * rollback floor, locks, staging, on-disk layout, activation, manifest
 * registration, uninstall); this module answers only the three registry calls
 * it makes (see reference-implementation/test/helpers/world-seams.ts):
 *
 * - the catalog: every shipped manifest, at the versions the world publishes;
 * - an artifact download: writes the verified layout the pinned installer core
 *   writes (profile/collection-profile.json, dist/collection-profile.mjs,
 *   provenance.json) for the asked version;
 * - the latest manifest of a connector.
 *
 * What the world publishes is `<world dir>/registry.json`; without it every
 * connector is published once, at its shipped manifest version. Each call reads
 * the `catalogue` dial and fails the way the real registry does, with the
 * installer core's own error class name, reason and message shape
 * (node_modules/@opendatalabs/data-connectors-tools/packages/connector-installer-core).
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { setTimeout as delay } from "node:timers/promises"
import { dirname, join } from "node:path"
import { errorAnswer, logCall } from "./call-log.ts"
import { readDials } from "./dials.ts"

export const SHIPPED_MANIFESTS = "reference-implementation/test/fixtures/shipped-manifests/connectors"
const REGISTRY = "ghcr.io"
const CATALOG_REPOSITORY = "pdp-connect/connector-catalog"
/** Longer than the install service's 12 s fallback wait, so a kept catalog is served instead. */
export const SLOW_REGISTRY_MS = 15_000

export interface ManifestFieldSchema {
  readonly type?: string | string[]
  readonly enum?: readonly unknown[]
  readonly format?: string
}

export interface Manifest {
  readonly [field: string]: unknown
  readonly connector_id?: string
  readonly connector_key?: string
  readonly display_name?: string
  readonly version?: string
  readonly streams?: readonly {
    readonly name: string
    readonly primary_key?: string[]
    readonly schema?: { readonly properties?: Readonly<Record<string, ManifestFieldSchema>>; readonly required?: readonly string[] }
  }[]
  readonly capabilities?: {
    readonly auth?: { readonly provider_identity_group?: string }
    readonly public_listing?: { readonly tier?: string }
    readonly refresh_policy?: { readonly background_safe?: boolean; readonly minimum_interval_seconds?: number }
  }
  readonly runtime_requirements?: {
    readonly bindings?: Readonly<Record<string, { readonly required?: boolean }>>
    readonly external_tools?: readonly unknown[]
  }
  readonly setup?: {
    readonly modality?: string
    readonly deployment_config?: readonly unknown[]
  }
}

/** Shipped manifests by their directory name (the key scenes use, e.g. "apple_contacts"). */
export function readShippedManifests(codeRoot: string): Map<string, Manifest> {
  const dir = join(codeRoot, SHIPPED_MANIFESTS)
  const out = new Map<string, Manifest>()
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name, "manifest.json")
    if (existsSync(file)) out.set(name, JSON.parse(readFileSync(file, "utf8")) as Manifest)
  }
  return out
}

/** The registry's key for a connector: the manifest's `connector_key` ("apple-contacts"). */
export const registryKey = (manifest: Manifest): string => String(manifest.connector_key)

export interface PublishedVersions {
  /** Oldest first; the last one is the latest. */
  readonly versions: readonly string[]
}

export interface WorldRegistry {
  /** Raised on every write; the catalog's `generated_at` follows it, so it never rolls back. */
  readonly revision: number
  readonly generatedAt: string
  /** By manifest directory name. A connector not listed is published at its manifest version. */
  readonly published: Readonly<Record<string, PublishedVersions>>
}

export const registryFile = (worldDir: string) => join(worldDir, "registry.json")

export function readRegistry(worldDir: string): WorldRegistry {
  const file = registryFile(worldDir)
  if (!existsSync(file)) return { generatedAt: "2026-11-01T00:00:00.000Z", published: {}, revision: 0 }
  return JSON.parse(readFileSync(file, "utf8")) as WorldRegistry
}

/** Publish versions for some connectors; the rest keep what they had. */
export function publish(worldDir: string, changes: Readonly<Record<string, PublishedVersions>>): WorldRegistry {
  const previous = readRegistry(worldDir)
  const revision = previous.revision + 1
  const next: WorldRegistry = {
    // Real time, never the scene clock: only the order matters, and it must not go back.
    generatedAt: new Date(Math.max(Date.now(), Date.parse(previous.generatedAt) + 1000)).toISOString(),
    published: { ...previous.published, ...changes },
    revision,
  }
  mkdirSync(worldDir, { recursive: true })
  const temp = `${registryFile(worldDir)}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`)
  renameSync(temp, registryFile(worldDir))
  return next
}

const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`
/** The artifact digest of one published version. Deterministic, so a world can name it. */
export const artifactDigest = (key: string, version: string) => sha(`world-artifact:${key}@${version}`)
const configDigest = (key: string, version: string) => sha(`world-config:${key}@${version}`)

export function publishedVersions(registry: WorldRegistry, name: string, manifest: Manifest): readonly string[] {
  return registry.published[name]?.versions ?? [String(manifest.version)]
}

export interface CatalogEntry {
  readonly bindings: Record<string, unknown>
  readonly catalog_connector_id: string
  readonly connector_id: string
  readonly connector_key: string
  readonly digest: string
  readonly display_name?: string
  readonly latest: boolean
  readonly published_at?: string
  readonly setup_modality: string | null
  readonly tier?: string
  readonly version: string
}

/** The catalog as the installer core would hand it to the install service, after its own normalization. */
export function catalogEntries(registry: WorldRegistry, manifests: Map<string, Manifest>): CatalogEntry[] {
  const entries: CatalogEntry[] = []
  for (const [name, manifest] of manifests) {
    const key = registryKey(manifest)
    const versions = publishedVersions(registry, name, manifest)
    const tier = manifest.capabilities?.public_listing?.tier
    versions.forEach((version, index) => {
      const latest = index === versions.length - 1
      entries.push({
        bindings: manifest.runtime_requirements?.bindings ?? {},
        catalog_connector_id: String(manifest.connector_id),
        connector_id: key,
        connector_key: key,
        digest: artifactDigest(key, version),
        latest,
        setup_modality: manifest.setup?.modality ?? null,
        version,
        ...(manifest.display_name ? { display_name: String(manifest.display_name) } : {}),
        ...(latest ? { published_at: registry.generatedAt } : {}),
        ...(typeof tier === "string" ? { tier } : {}),
      })
    })
  }
  return entries
}

/** The installer core's error, as the install service tells "unreachable" from "refused". */
export class OciRegistryError extends Error {
  constructor(
    message: string,
    readonly reason: string
  ) {
    super(message)
    this.name = "OciRegistryError"
  }
}

function catalogFailure(dial: string): OciRegistryError | null {
  const latest = `${REGISTRY}/${CATALOG_REPOSITORY}:latest`
  if (dial === "down") return new OciRegistryError(`Refusing to resolve ${latest}: manifest request failed: fetch failed`, "unverifiable")
  if (dial === "denied")
    return new OciRegistryError(`Refusing to resolve ${latest}: the manifest endpoint returned HTTP 403 (registry said: denied)`, "unverifiable")
  if (dial === "refuses") return new OciRegistryError("Catalog layer has an invalid digest or size", "tampered")
  return null
}

function artifactFailure(dial: string, entry: { connector_key: string; digest: string }): OciRegistryError | null {
  const where = `${REGISTRY}/pdp-connect/connector/${entry.connector_key}`
  if (dial === "down" || dial === "install-fails") return new OciRegistryError(`Failed to fetch ${where}@${entry.digest}: manifest request failed: fetch failed`, "unverifiable")
  if (dial === "denied") return new OciRegistryError(`Failed to fetch blob ${entry.digest} from ${where}: HTTP 403`, "denied")
  if (dial === "refuses") return new OciRegistryError(`Blob ${entry.digest} from ${where} hashes to ${sha("tampered")}`, "tampered")
  return null
}

function manifestOf(manifests: Map<string, Manifest>, connectorKey: string): [string, Manifest] {
  for (const [name, manifest] of manifests) if (registryKey(manifest) === connectorKey) return [name, manifest]
  throw new OciRegistryError(`${REGISTRY}/pdp-connect/connector/${connectorKey} is not published`, "absent")
}

/**
 * The three registry calls, for the scene entry’s explicit registry dependencies.
 * `program(connectorKey)` is the text of the artifact's entrypoint: the server runs an
 * installed connector's own entrypoint, so in a world it is the scene connector.
 */
export function createWorldRegistry(worldDir: string, codeRoot: string, program: (connectorKey: string) => string) {
  const manifests = readShippedManifests(codeRoot)
  async function answer<T>(operation: string, detail: Record<string, unknown>, run: (dial: string) => T | Promise<T>): Promise<T> {
    const dial = readDials(worldDir).catalogue
    try {
      if (dial === "slow") await delay(SLOW_REGISTRY_MS)
      const result = await run(dial)
      logCall(worldDir, { answer: "ok", caller: null, dependency: "catalogue", detail, dial, operation })
      return result
    } catch (error) {
      logCall(worldDir, { answer: errorAnswer(error), caller: null, dependency: "catalogue", detail, dial, operation })
      throw error
    }
  }
  return {
    catalogLoader: () =>
      answer("catalog", {}, dial => {
        const failure = catalogFailure(dial)
        if (failure) throw failure
        const registry = readRegistry(worldDir)
        return { entries: dial === "empty" ? [] : catalogEntries(registry, manifests), generatedAt: registry.generatedAt }
      }),
    fetchCatalogManifest: (entry: { connector_key: string; digest: string; version?: string }) =>
      answer("latest-manifest", { connector: entry.connector_key, version: entry.version }, dial => {
        const failure = artifactFailure(dial, entry)
        if (failure) throw failure
        const [, manifest] = manifestOf(manifests, entry.connector_key)
        return { ...manifest, version: entry.version ?? manifest.version }
      }),
    installArtifact: (root: string, entry: { connector_key: string; digest: string; version?: string }) =>
      answer("download-artifact", { connector: entry.connector_key, version: entry.version }, dial => {
        const unreachable = dial === "one-install-fails" && entry.version?.endsWith("-offline")
        const failure = artifactFailure(unreachable ? "install-fails" : dial, entry)
        if (failure) throw failure
        const [name, manifest] = manifestOf(manifests, entry.connector_key)
        const version = entry.version ?? String(manifest.version)
        if (entry.digest !== artifactDigest(entry.connector_key, version))
          throw new OciRegistryError(`Blob ${entry.digest} from ${REGISTRY}/pdp-connect/connector/${entry.connector_key} hashes to ${artifactDigest(entry.connector_key, version)}`, "tampered")
        // The layout the pinned installer core leaves in its staging directory.
        const write = (path: string, text: string) => {
          mkdirSync(dirname(join(root, path)), { recursive: true })
          writeFileSync(join(root, path), text)
        }
        write("profile/collection-profile.json", `${JSON.stringify({ ...manifest, version }, null, 2)}\n`)
        write("dist/collection-profile.mjs", `// World artifact for ${name}@${version}.\n${program(entry.connector_key)}`)
        write("provenance.json", `${JSON.stringify({ connector: entry.connector_key, digest: entry.digest, version, world: true }, null, 2)}\n`)
        return configDigest(entry.connector_key, version)
      }),
  }
}
