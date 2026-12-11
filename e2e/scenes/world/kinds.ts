// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Connector kinds, computed from manifest fields only, never from a connector's
 * name. A kind is what decides how the console offers and runs a connector:
 *
 * - setup: how a person adds it (`setup.modality`, else the bindings it needs);
 * - signInApp: whether it needs a shared sign-in app (an OAuth app the server
 *   holds for every connection: `capabilities.auth.provider_identity_group` or
 *   `setup.deployment_config`);
 * - schedule: whether it may run in the background (`refresh_policy.background_safe`);
 * - listing: its public listing tier (`capabilities.public_listing.tier`), which
 *   gates where it is shown and whether it is enrolled in schedules.
 *
 * Whether a connector can be updated or uninstalled is not a kind: every catalogue
 * connector can be, and the Settings rows decide it from world state (a newer
 * published version; no source using it). Whether its code is pinned on this server
 * (a local-collector profile) is a server fact, not a manifest field; see facts.
 */

import type { Manifest } from "./registry.ts"

export type SetupKind =
  | "key"
  | "password-then-browser"
  | "file-import"
  | "provider-sign-in"
  | "browser-sign-in"
  | "files-on-this-computer"
  | "desktop-app-session"
  | "paired-tool"
  | "no-setup-network"

export interface ConnectorKind {
  readonly setup: SetupKind
  readonly signInApp: "shared" | "none"
  readonly schedule: "background" | "owner-present"
  readonly listing: string
}

const required = (manifest: Manifest, binding: string) => manifest.runtime_requirements?.bindings?.[binding]?.required === true

export function setupKind(manifest: Manifest): SetupKind {
  const modality = manifest.setup?.modality
  if (modality === "static_secret") return required(manifest, "browser") ? "password-then-browser" : "key"
  if (modality === "manual_or_upload") return "file-import"
  if (modality === "provider_authorization") return "provider-sign-in"
  if (required(manifest, "desktop_session")) return "desktop-app-session"
  if (required(manifest, "browser")) return "browser-sign-in"
  if (Array.isArray(manifest.runtime_requirements?.external_tools)) return "paired-tool"
  if (required(manifest, "filesystem")) return "files-on-this-computer"
  return "no-setup-network"
}

/** True when the manifest says it uses a shared sign-in app. */
export function needsSharedSignInApp(manifest: Manifest): boolean {
  const group = manifest.capabilities?.auth?.provider_identity_group
  return (typeof group === "string" && group.trim() !== "") || Array.isArray(manifest.setup?.deployment_config)
}

export function connectorKind(manifest: Manifest): ConnectorKind {
  return {
    listing: String(manifest.capabilities?.public_listing?.tier ?? "unlisted"),
    schedule: manifest.capabilities?.refresh_policy?.background_safe === true ? "background" : "owner-present",
    setup: setupKind(manifest),
    signInApp: needsSharedSignInApp(manifest) ? "shared" : "none",
  }
}

export const kindId = (kind: ConnectorKind) => `${kind.setup}/${kind.signInApp === "shared" ? "shared-app" : "own-sign-in"}/${kind.schedule}/${kind.listing}`

/** Every kind and its connectors (manifest directory names), kinds sorted by id. */
export function kindsOf(manifests: ReadonlyMap<string, Manifest>): { id: string; kind: ConnectorKind; connectors: string[] }[] {
  const byId = new Map<string, { id: string; kind: ConnectorKind; connectors: string[] }>()
  for (const [name, manifest] of manifests) {
    const kind = connectorKind(manifest)
    const id = kindId(kind)
    const row = byId.get(id) ?? { connectors: [], id, kind }
    row.connectors.push(name)
    byId.set(id, row)
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
}
