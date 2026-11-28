// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Facts: what is so in a world, for a judge to hold a page against. Read from the
 * server (its database, read-only, and its owner API), the world's dials and
 * registry, and the shipped manifests. Never from the console code under
 * judgment: this module and everything it imports stay out of apps/console
 * (proved by facts.test.ts). What the console decided from the same answers is
 * a separate record (`consoleDecided` in a shot), not a fact.
 */

import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { APIRequestContext } from "playwright"
import { readCalls } from "./call-log.ts"
import { type Dials, readDials } from "./dials.ts"
import { connectorKind, type ConnectorKind, needsSharedSignInApp } from "./kinds.ts"
import { mintOwnerToken, ownerApi } from "./owner-api.ts"
import { type Manifest, publishedVersions, readRegistry, readShippedManifests, registryKey } from "./registry.ts"

export interface WorldHandle {
  readonly asUrl: string
  readonly rsUrl: string
  readonly dbPath: string
  readonly dataDir: string
  readonly worldDir: string
  readonly codeRoot: string
}

export interface ConnectorFacts {
  readonly connector: string
  readonly name: string
  readonly kind: ConnectorKind
  readonly published: { readonly latest: string; readonly versions: readonly string[] }
  /** The active install's version; null when not installed. */
  readonly installed: string | null
  readonly updateAvailable: boolean
  /** Sources (connections, revoked ones excluded) that use this connector. */
  readonly sourcesUsing: number
  /** Uninstall is allowed by the server only when no source uses it. */
  readonly uninstallAllowedByServer: boolean
  /** The server runs its own pinned profile for this connector (a local-collector pin), whatever is installed. */
  readonly pinnedOnServer: boolean
  readonly needsSharedSignInApp: boolean
}

export interface SourceFacts {
  readonly id: string
  readonly connector: string
  readonly name: string | null
  readonly status: string
  readonly kind: ConnectorKind | null
  readonly installedVersion: string | null
  readonly latestVersion: string | null
  readonly lastRun: { readonly status: string; readonly reason: string | null; readonly message: string | null; readonly startedAt: string | null; readonly endedAt: string | null; readonly records: number | null } | null
  readonly runs: number
  readonly schedule: { readonly enabled: boolean; readonly intervalSeconds: number } | null
  readonly needsSharedSignInApp: boolean
}

export interface WorldFacts {
  readonly at: string
  readonly dials: Dials
  readonly catalogue: {
    readonly answer: "fresh" | "kept-copy" | "unavailable"
    readonly fetchedAt: string | null
    readonly error: string | null
    readonly entries: number
  }
  readonly connectors: readonly ConnectorFacts[]
  readonly sources: readonly SourceFacts[]
  readonly apps: readonly { readonly client: string; readonly name: string | null; readonly grants: readonly { readonly id: string; readonly status: string; readonly sources: readonly string[]; readonly streams: readonly string[] }[] }[]
  readonly tokens: { readonly active: number; readonly revoked: number }
  readonly devices: {
    readonly ownerSessions: readonly { readonly label: string | null; readonly userAgent: string | null; readonly active: boolean }[]
    readonly collectors: readonly { readonly name: string | null; readonly status: string }[]
    readonly pushSubscriptions: number
  }
  readonly password: { readonly source: string | null; readonly chosenByOwner: boolean; readonly serverAnswer: unknown }
  readonly signInApps: {
    /** Groups the server lists for the Sign-in apps page. */
    readonly serverGroups: readonly { readonly group: string; readonly configured: boolean }[]
    /** Sources whose connector's manifest says it uses a shared sign-in app. */
    readonly sourcesNeedingOne: readonly string[]
  }
  readonly storage: {
    readonly searchIndex: { readonly state: string | null; readonly kind: string | null; readonly backfillRows: number }
    readonly searchByMeaning: { readonly backend: string | null; readonly available: boolean | null; readonly modelOnDisk: boolean | null; readonly warmStatus: string | null }
    readonly warnings: readonly string[]
  }
  /** Calls to each dependency so far, and the last answer. */
  readonly dependencyCalls: Readonly<Record<string, { readonly calls: number; readonly last: string }>>
}

function pinnedConnectors(codeRoot: string): Set<string> {
  const dir = join(codeRoot, "reference-implementation/server/local-collector-profiles")
  if (!existsSync(dir)) return new Set()
  return new Set(readdirSync(dir).filter(name => name.endsWith(".pin.json")).map(name => name.replace(/\.pin\.json$/, "")))
}

const parse = (text: unknown): any => {
  try {
    return typeof text === "string" ? JSON.parse(text) : null
  } catch {
    return null
  }
}

/** AS routes the console reads with the owner's session cookie. */
async function asGet(request: APIRequestContext, url: string): Promise<{ status: number; body: any }> {
  const response = await request.get(url, { headers: { Accept: "application/json" } })
  const text = await response.text()
  return { body: parse(text) ?? text, status: response.status() }
}

/**
 * The facts of a running world. `request` carries the owner's session cookie (the
 * seed's signed-in browser context); `connections` names sources by their scene alias.
 */
export async function worldFacts(world: WorldHandle, request: APIRequestContext, connections: Record<string, string> = {}): Promise<WorldFacts> {
  const dials = readDials(world.worldDir)
  const manifests = readShippedManifests(world.codeRoot)
  const byKey = new Map<string, [string, Manifest]>([...manifests].map(([name, manifest]) => [registryKey(manifest), [name, manifest]]))
  const registry = readRegistry(world.worldDir)
  const pinned = pinnedConnectors(world.codeRoot)
  const api = ownerApi(world.rsUrl, await mintOwnerToken(request, world.asUrl))
  const db = new DatabaseSync(world.dbPath, { readOnly: true })
  try {
    const all = <T>(sql: string, ...args: (string | number)[]) => {
      try {
        return db.prepare(sql).all(...args) as T[]
      } catch {
        return [] as T[]
      }
    }

    // The catalogue as the server answers it now (the call itself obeys the dial).
    const catalog = await (async () => {
      try {
        const body = (await api.get("/v1/owner/connector-install/catalog")) as { data: unknown[]; fresh: boolean; fetched_at?: string }
        return { answer: body.fresh ? "fresh" : "kept-copy", entries: body.data.length, error: null, fetchedAt: body.fetched_at ?? null } as const
      } catch (error) {
        return { answer: "unavailable", entries: 0, error: (error as Error).message, fetchedAt: null } as const
      }
    })()

    const installs = new Map(
      all<{ connector_id: string; record_json: string }>("SELECT connector_id, record_json FROM connector_installs").map(row => [row.connector_id, parse(row.record_json)?.version ?? null])
    )
    const instances = all<{ connector_instance_id: string; connector_id: string; display_name: string | null; status: string }>(
      "SELECT connector_instance_id, connector_id, display_name, status FROM connector_instances ORDER BY rowid"
    )
    const live = instances.filter(row => row.status !== "revoked")
    const latestOf = (key: string) => {
      const found = byKey.get(key)
      if (!found) return null
      const versions = publishedVersions(registry, found[0], found[1])
      return versions[versions.length - 1] ?? null
    }

    const connectors: ConnectorFacts[] = [...byKey]
      .filter(([key]) => installs.has(key) || live.some(row => row.connector_id === key))
      .map(([key, [name, manifest]]) => {
        const versions = publishedVersions(registry, name, manifest)
        const installed = installs.get(key) ?? null
        const sourcesUsing = live.filter(row => row.connector_id === key).length
        return {
          connector: key,
          installed,
          kind: connectorKind(manifest),
          name: String(manifest.display_name ?? key),
          needsSharedSignInApp: needsSharedSignInApp(manifest),
          pinnedOnServer: pinned.has(key),
          published: { latest: versions[versions.length - 1]!, versions },
          sourcesUsing,
          uninstallAllowedByServer: installed !== null && sourcesUsing === 0,
          updateAvailable: installed !== null && installed !== versions[versions.length - 1],
        }
      })

    const alias = new Map(Object.entries(connections).map(([as, id]) => [id, as]))
    const sources: SourceFacts[] = instances.map(row => {
      const runs = all<any>(
        "SELECT status, terminal_reason, failure_reason, connector_error_json, started_at, completed_at, records_emitted FROM run_history WHERE connector_instance_id = ? ORDER BY id DESC",
        row.connector_instance_id
      )
      const last = runs[0]
      const schedule = all<any>("SELECT enabled, interval_seconds FROM connector_schedules WHERE connector_instance_id = ?", row.connector_instance_id)[0]
      const manifest = byKey.get(row.connector_id)?.[1]
      return {
        connector: row.connector_id,
        id: alias.has(row.connector_instance_id) ? `${alias.get(row.connector_instance_id)}:${row.connector_instance_id}` : row.connector_instance_id,
        installedVersion: installs.get(row.connector_id) ?? null,
        kind: manifest ? connectorKind(manifest) : null,
        lastRun: last
          ? {
              endedAt: last.completed_at ?? null,
              message: parse(last.connector_error_json)?.message ?? null,
              reason: last.terminal_reason ?? last.failure_reason ?? null,
              records: last.records_emitted ?? null,
              startedAt: last.started_at ?? null,
              status: last.status,
            }
          : null,
        latestVersion: latestOf(row.connector_id),
        name: row.display_name,
        needsSharedSignInApp: manifest ? needsSharedSignInApp(manifest) : false,
        runs: runs.length,
        schedule: schedule ? { enabled: schedule.enabled === 1, intervalSeconds: schedule.interval_seconds } : null,
        status: row.status,
      }
    })

    const clients = new Map(all<any>("SELECT client_id, metadata_json FROM oauth_clients").map(row => [row.client_id, parse(row.metadata_json)?.client_name ?? null]))
    const grantsByClient = new Map<string, WorldFacts["apps"][number]["grants"][number][]>()
    for (const row of all<any>("SELECT grant_id, client_id, status, grant_json FROM grants ORDER BY issued_at")) {
      const grant = parse(row.grant_json) ?? {}
      const details: any[] = grant.authorization_details ?? grant.details ?? []
      const list = grantsByClient.get(row.client_id) ?? []
      list.push({
        id: row.grant_id,
        sources: details.map(detail => String(detail?.source?.id ?? "")).filter(Boolean),
        status: row.status,
        streams: details.flatMap(detail => (detail?.streams ?? []).map((stream: any) => String(stream?.name ?? stream))),
      })
      grantsByClient.set(row.client_id, list)
    }
    const tokenRows = all<{ revoked: number; token_kind: string }>("SELECT revoked, token_kind FROM tokens")

    const password = await asGet(request, `${world.asUrl}/owner/password`)
    // The desktop's record that the owner chose the password (reference-implementation/server/owner-password-owner-set.ts).
    const marker = join(world.dataDir, "owner-password-owner-set.json")
    const providerApps = await asGet(request, `${world.asUrl}/_ref/provider-app-config`)
    const deployment = await asGet(request, `${world.asUrl}/_ref/deployment`)
    const semantic = deployment.body?.semantic ?? {}

    const callSummary: Record<string, { calls: number; last: string }> = {}
    for (const call of readCalls(world.worldDir)) callSummary[call.dependency] = { calls: (callSummary[call.dependency]?.calls ?? 0) + 1, last: `${call.operation}: ${call.answer}` }

    return {
      apps: [...grantsByClient].map(([client, grants]) => ({ client, grants, name: clients.get(client) ?? null })),
      at: new Date().toISOString(),
      catalogue: catalog,
      connectors,
      dependencyCalls: callSummary,
      devices: {
        collectors: all<any>("SELECT display_name, status FROM device_exporters").map(row => ({ name: row.display_name, status: row.status })),
        ownerSessions: all<any>("SELECT label, user_agent, revoked_at, expires_at FROM owner_sessions").map(row => ({
          // Unix seconds, on the server's (scene) clock.
          active: !row.revoked_at && (!row.expires_at || Number(row.expires_at) * 1000 > Date.now()),
          label: row.label,
          userAgent: row.user_agent,
        })),
        pushSubscriptions: all<any>("SELECT id FROM web_push_subscriptions WHERE revoked_at IS NULL").length,
      },
      dials,
      password: {
        chosenByOwner: existsSync(marker),
        serverAnswer: password.status === 200 ? password.body : { status: password.status },
        source: password.body?.source ?? null,
      },
      signInApps: {
        serverGroups: (providerApps.body?.groups ?? []).map((group: any) => ({
          configured: (group.logical_keys ?? []).every((key: any) => key.configured === true),
          group: String(group.identity_group),
        })),
        sourcesNeedingOne: sources.filter(source => source.needsSharedSignInApp && source.status !== "revoked").map(source => source.id),
      },
      sources,
      storage: {
        searchByMeaning: {
          available: semantic.backend?.available ?? null,
          backend: semantic.backend?.kind ?? semantic.backend?.model ?? null,
          modelOnDisk: semantic.backend?.model_cache_present ?? null,
          warmStatus: semantic.backend?.warm_status?.status ?? semantic.backend?.warm_status ?? null,
        },
        searchIndex: {
          backfillRows: all("SELECT 1 FROM semantic_search_backfill_progress").length,
          kind: semantic.index?.kind ?? null,
          state: semantic.index?.state ?? null,
        },
        warnings: (deployment.body?.warnings ?? []).map((warning: any) => String(warning.code ?? warning)),
      },
      tokens: { active: tokenRows.filter(row => !row.revoked).length, revoked: tokenRows.filter(row => row.revoked).length },
    }
  } finally {
    db.close()
  }
}
