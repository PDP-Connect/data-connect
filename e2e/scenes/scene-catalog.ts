// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A connector install service for scenes that show "Updates are ready". The real one reads a
 * signed catalog from ghcr.io, which a scene cannot reach. This one answers the same questions
 * (`catalog`, `catalogView`, `status`, `installedConnectorIds`) from a fixture file the scene
 * writes (`SCENE_CATALOG_FILE`): for each connector an installed version and a newer one in the
 * catalog. Installing, updating and uninstalling are refused: a scene photographs the notice,
 * it does not run an install.
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

export interface CatalogFixtureEntry {
  readonly connector: string
  readonly installed: string
  readonly available: string
}

const digest = (version: string) => `sha256:${Buffer.from(`scene-${version}`).toString("hex").padEnd(64, "0").slice(0, 64)}`

function read(file: string): readonly CatalogFixtureEntry[] {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as CatalogFixtureEntry[]) : []
}

export function createSceneInstallService(file: string, manifestDir?: string) {
  const refuse = () => Promise.reject(new Error("A scene does not install connectors."))
  const catalog = async () =>
    read(file).map(entry => ({
      bindings: {},
      connector_id: entry.connector,
      connector_key: entry.connector,
      digest: digest(entry.available),
      latest: true,
      published_at: "2026-11-20T00:00:00Z",
      tier: "supported",
      version: entry.available,
    }))
  const status = async () =>
    read(file).map(entry => ({
      activatedAt: "2026-11-01T00:00:00Z",
      bindings: {},
      configDigest: digest("config"),
      connectorId: entry.connector,
      digest: digest(entry.installed),
      entrypointPath: "entrypoint.mjs",
      entrypointSha256: digest("entrypoint"),
      manifest: {},
      manifestPath: "manifest.json",
      manifestSha256: digest("manifest"),
      provenancePath: "provenance.json",
      provenanceSha256: digest("provenance"),
      registry: "ghcr.io" as const,
      repository: `pdp-connect/connector/${entry.connector}`,
      root: "/scene",
      tier: "supported",
      version: entry.installed,
    }))
  return {
    addLocalSource: refuse,
    catalog,
    catalogView: async () => ({ entries: await catalog(), fetchedAt: "2026-11-27T00:00:00Z", fresh: true }),
    // A real install has a verified package for each installed connector, with its own manifest. The scene
    // installs the shipped manifest for each connector it lists as installed, so the server's readiness
    // verdict (browser-bound, host ready) is computed from the real manifest, not from a missing package.
    inspectSelected: async (connectorId: string) => {
      const entry = read(file).find(item => item.connector === connectorId || connectorId.endsWith(`/${item.connector}`))
      const path = entry && manifestDir ? join(manifestDir, entry.connector, "manifest.json") : null
      if (!(entry && path && existsSync(path))) return { status: "none" as const }
      return {
        digest: digest(entry.installed),
        manifest: JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>,
        source: "installed" as const,
        status: "active" as const,
        version: entry.installed,
      }
    },
    install: refuse,
    installedConnectorIds: async () => (await status()).map(record => record.connectorId),
    listLocalSources: async () => [],
    reloadLocalSource: refuse,
    removeLocalSource: refuse,
    selectLocalSource: refuse,
    status,
    uninstall: refuse,
    update: refuse,
  }
}
