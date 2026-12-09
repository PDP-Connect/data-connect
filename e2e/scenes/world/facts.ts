// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Facts: what is so in a world, for a judge to hold a page against. Observations
 * only:
 *
 * - Read from the server's own state (its database, read-only; the catalogue it last
 *   verified and kept on disk) and from owner GET routes the console also reads, with
 *   the owner session the world already holds. Reading facts never makes a request
 *   that changes the world: no token is minted, no registry call is made.
 * - Raw values, not the product's rules re-derived here. Where the server itself
 *   answers a question through its API, the answer is reported under a `server…`
 *   name. Rules a judge needs (is an update offered, may this be uninstalled) are the
 *   judge's to reason about from the raw values.
 * - A read that fails is `{ unknown: <error> }`, never an empty list or a zero.
 * - Times are compared with the scene clock, as the server compares them.
 *
 * Never from the console code under judgment: this module and everything it
 * imports stay out of apps/console (world-facts.test.ts). What the console decided
 * is a separate record (`consoleDecided` in a shot).
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { APIRequestContext } from "playwright"
import { readCalls } from "./call-log.ts"
import { type Dials, readDials } from "./dials.ts"
import { connectorKind, type ConnectorKind, needsSharedSignInApp } from "./kinds.ts"
import { type Manifest, publishedVersions, readRegistry, readShippedManifests, registryKey } from "./registry.ts"

type CatalogVersion = { readonly digest: string; readonly version?: string | null }
type ConnectorSummary = { readonly connector_instance_id?: string; readonly connection_id?: string; readonly connector_implementation?: { readonly state?: string } }
type ProviderGroup = { readonly identity_group: string; readonly logical_keys?: readonly { readonly configured: unknown; readonly logical_key: string }[] }
type PendingApproval = { readonly approval_id?: string; readonly id?: string; readonly client_name?: string | null; readonly client_id?: string | null }
type GrantStream = string | { readonly name?: string }
type GrantDetail = { readonly source?: { readonly id?: string }; readonly streams?: readonly GrantStream[] }
type StoredGrant = GrantDetail & { readonly authorization_details?: readonly GrantDetail[]; readonly details?: readonly GrantDetail[] }
type RunRow = {
  readonly completed_at: string | null
  readonly connector_error_json: string | null
  readonly failure_reason: string | null
  readonly records_emitted: number | null
  readonly started_at: string | null
  readonly status: string
  readonly terminal_reason: string | null
  readonly trigger_kind: string | null
}

export interface WorldHandle {
  readonly asUrl: string
  readonly dbPath: string
  readonly dataDir: string
  readonly worldDir: string
  readonly codeRoot: string
  readonly clockFile: string
}

/** A value, or why it could not be read. */
export type Known<T> = T | { readonly unknown: string }

const unknown = (error: unknown): { unknown: string } => ({ unknown: error instanceof Error ? error.message : String(error) })

function fail<T>(value: Known<T>): value is Extract<Known<T>, { readonly unknown: string }> {
  return typeof value === "object" && value !== null && "unknown" in value
}

function known<T>(read: () => T): Known<T> {
  try {
    return read()
  } catch (error) {
    return unknown(error)
  }
}

export interface ConnectorFacts {
  readonly connector: string
  readonly name: string
  /** Computed from manifest fields by world/kinds.ts (the tool's taxonomy, not a server answer). */
  readonly kind: ConnectorKind | null
  readonly manifestDeclaresSharedSignInApp: boolean
  /** What the world's registry publishes (a world input). */
  readonly registryPublishes: { readonly versions: readonly string[]; readonly latest: string | null }
  /** The server's active install record. */
  readonly installed: Known<{ readonly version: string | null; readonly digest: string } | null>
  /** The latest entry of the catalogue the server last verified and kept (`connector-catalog-snapshot.json`). */
  readonly serverCatalogueLatest: Known<{ readonly version: string | null; readonly digest: string } | null>
  /** Every connection row that uses this connector, counted by status (revoked rows included). */
  readonly connectionRowsByStatus: Known<Readonly<Record<string, number>>>
  /** Rows in the controller's active-runs table for this connector. */
  readonly activeRuns: Known<number>
  /** The server keeps its own pinned local-collector profile for this connector (a pin file exists). */
  readonly serverPinFileExists: boolean
}

export interface SourceFacts {
  readonly id: string
  readonly connector: string
  readonly name: string | null
  readonly status: string
  readonly kind: ConnectorKind | null
  readonly lastRun: Known<{
    readonly status: string
    readonly reason: string | null
    readonly message: Known<string | null>
    readonly startedAt: string | null
    readonly endedAt: string | null
    readonly records: number | null
    /** How the run was started (run_history.trigger_kind). */
    readonly trigger: string | null
  } | null>
  readonly runs: Known<number>
  /**
   * Every run, newest first (at most 50): a page about the past is judged against the whole history,
   * not only the last run.
   */
  readonly history: Known<readonly { readonly status: string; readonly reason: string | null; readonly startedAt: string | null; readonly endedAt: string | null; readonly records: number | null; readonly trigger: string | null }[]>
  /** Records stored for this source (rows in `records`). */
  readonly records: Known<number>
  /** Records stored for this source, by stream. */
  readonly recordsByStream: Known<Readonly<Record<string, number>>>
  /**
   * Whether this source's connector has an active record in the install service's table now. A
   * connector the server registered another way (a scene's fixture catalogue) can run without one,
   * so this alone does not say a source can run: `serverImplementationState` does.
   */
  readonly connectorInstalledNow: Known<boolean>
  /**
   * What can run now, as the server says: `connector_implementation.state` for this connection in
   * `GET /_ref/connectors` (for example "installed" or "not_installed"); null when the server gives none.
   */
  readonly serverImplementationState?: Known<string | null>
  readonly schedule: Known<{ readonly enabled: boolean; readonly intervalSeconds: number } | null>
  readonly manifestDeclaresSharedSignInApp: boolean
}

export interface WorldFacts {
  /** Real time plus the scene clock's offset: it advances with wall time between two reads. */
  readonly sceneTime: Known<string>
  readonly dials: Dials
  readonly serverCatalogue: Known<{ readonly lastVerifiedAt: string; readonly generatedAt: string | null; readonly entries: number } | null>
  readonly connectors: Known<readonly ConnectorFacts[]>
  readonly sources: Known<readonly SourceFacts[]>
  readonly apps: Known<readonly { readonly client: string; readonly name: Known<string | null>; readonly grants: readonly { readonly id: string; readonly status: string; readonly sources: Known<readonly string[]>; readonly streams: Known<readonly string[]> }[] }[]>
  /** Token rows: `unrevokedUnexpired` compares `expires_at` with the scene clock. */
  readonly tokens: Known<{
    readonly rows: number
    readonly revoked: number
    readonly expired: number
    readonly unrevokedUnexpired: number
    /** Unrevoked, unexpired rows by `token_kind` and client. */
    readonly liveByKind: Readonly<Record<string, number>>
  }>
  /** `GET /_ref/approvals`: app requests waiting for the owner, as the server lists them. */
  readonly serverPendingApprovals: Known<readonly { readonly client: string | null; readonly id: string }[]>
  readonly devices: {
    readonly ownerSessions: Known<readonly { readonly label: string | null; readonly userAgent: string | null; readonly revoked: boolean; readonly expiredAtSceneTime: Known<boolean> }[]>
    readonly collectors: Known<readonly { readonly name: string | null; readonly status: string }[]>
    readonly pushSubscriptionsNotRevoked: Known<number>
  }
  readonly password: {
    /** `GET /owner/password`, as the console reads it. */
    readonly serverAnswer: Known<unknown>
    /** The desktop's "owner chose this password" marker file exists. */
    readonly ownerChoseMarkerExists: boolean
    /** When the stored password verifier last changed (owner_password_verifier.updated_at); null when none is stored. */
    readonly verifierUpdatedAt: Known<number | null>
  }
  readonly signInApps: {
    /** `GET /_ref/provider-app-config`: the groups the server lists, with each field's `configured` as it says. */
    readonly serverGroups: Known<readonly { readonly group: string; readonly fields: Known<readonly { readonly key: string; readonly configured: unknown }[]> }[]>
    /** Sources whose connector's manifest declares a shared sign-in app (world/kinds.ts reading). */
    readonly sourcesWhoseManifestDeclaresOne: Known<readonly string[]>
  }
  readonly storage: {
    /** `GET /_ref/deployment` `semantic` and `warnings`, as the server answers. */
    readonly serverSemantic: Known<unknown>
    readonly serverWarnings: Known<readonly string[]>
    readonly semanticBackfillRows: Known<number>
  }
  /** Calls to each dependency so far, and the last answer (the world's call log). */
  readonly dependencyCalls: Readonly<Record<string, { readonly calls: number; readonly last: string }>>
}

function pinnedConnectors(codeRoot: string): Set<string> {
  const dir = join(codeRoot, "reference-implementation/server/local-collector-profiles")
  if (!existsSync(dir)) return new Set()
  return new Set(readdirSync(dir).filter(name => name.endsWith(".pin.json")).map(name => name.replace(/\.pin\.json$/, "")))
}

const parse = (text: unknown): unknown => {
  try {
    return typeof text === "string" ? JSON.parse(text) : null
  } catch {
    return null
  }
}

/** An owner GET the console makes with the session cookie. Throws on a failed answer. */
async function ownerGet<Body = unknown>(request: APIRequestContext, url: string): Promise<Body> {
  const response = await request.get(url, { headers: { Accept: "application/json" } })
  const text = await response.text()
  if (!response.ok()) throw new Error(`GET ${new URL(url).pathname} answered ${response.status()}: ${text.slice(0, 300)}`)
  const body = parse(text)
  if (body === null) throw new Error(`GET ${new URL(url).pathname} did not answer JSON`)
  return body as Body
}

const asyncKnown = async <T>(read: () => Promise<T>): Promise<Known<T>> => read().catch(unknown)

/** Seconds or an ISO time, as the server stores expiry; null when it never expires; throws when unreadable. */
function expiryMs(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null
  if (typeof value === "number" || /^\d+$/.test(String(value))) return Number(value) * (Number(value) > 1e12 ? 1 : 1000)
  const parsed = Date.parse(String(value).includes("T") ? String(value) : `${String(value).replace(" ", "T")}Z`)
  if (!Number.isFinite(parsed)) throw new Error(`unreadable expiry ${JSON.stringify(value).slice(0, 40)}`)
  return parsed
}

/** JSON that must parse: a malformed stored record is an unknown fact, never an empty one. */
function strict<Value = unknown>(text: unknown, what: string): Value {
  if (typeof text !== "string") throw new Error(`${what} is not stored text`)
  try {
    return JSON.parse(text) as Value
  } catch {
    throw new Error(`${what} is not valid JSON`)
  }
}

/** An install record must be an object with a digest: valid JSON of another shape is unknown, not missing. */
export function installRecord(value: unknown, connector: string): { digest: string; version?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`the install record of ${connector} is not an object`)
  const record = value as Record<string, unknown>
  if (typeof record.digest !== "string" || !record.digest) throw new Error(`the install record of ${connector} has no digest`)
  if (record.version !== undefined && typeof record.version !== "string") throw new Error(`the install record of ${connector} has a version that is not text`)
  return record as { digest: string; version?: string }
}

/**
 * The facts of a running world. `request` carries the owner session the world already
 * holds; `connections` names sources by their scene alias.
 */
export async function worldFacts(world: WorldHandle, request: APIRequestContext, connections: Record<string, string> = {}): Promise<WorldFacts> {
  const dials = readDials(world.worldDir)
  // The scene clock: real time plus the scene's offset, so it advances with wall time between reads.
  const offset = known(() => {
    const value = Number(JSON.parse(readFileSync(world.clockFile, "utf8")).offsetMs)
    if (!Number.isFinite(value)) throw new Error("the scene clock file has no offset")
    return value
  })
  const now = fail(offset) ? null : Date.now() + offset
  /** Is this expiry past at scene time? Throws when either is unknown. */
  const past = (value: unknown) => {
    if (now === null) throw new Error(`scene time unknown: ${(offset as { unknown: string }).unknown}`)
    const at = expiryMs(value)
    return at !== null && at <= now
  }
  const manifests = readShippedManifests(world.codeRoot)
  const byKey = new Map<string, [string, Manifest]>([...manifests].map(([name, manifest]) => [registryKey(manifest), [name, manifest]]))
  const registry = readRegistry(world.worldDir)
  const pinned = pinnedConnectors(world.codeRoot)
  const db = new DatabaseSync(world.dbPath, { readOnly: true })
  try {
    const rows = <T>(sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args) as T[]

    const snapshotFile = join(world.dataDir, "connector-catalog-snapshot.json")
    const snapshot = known(() => {
      if (!existsSync(snapshotFile)) return null
      const body = JSON.parse(readFileSync(snapshotFile, "utf8")) as { entries: readonly (CatalogVersion & { connector_id: string; latest: boolean })[]; fetched_at: string; generated_at?: string }
      return { entries: body.entries, fetchedAt: String(body.fetched_at), generatedAt: body.generated_at ?? null }
    })
    const installs = known(
      () =>
        new Map(
          rows<{ connector_id: string; record_json: string }>("SELECT connector_id, record_json FROM connector_installs").map(row => [
            row.connector_id,
            known(() => installRecord(strict(row.record_json, `the install record of ${row.connector_id}`), row.connector_id)),
          ])
        )
    )
    const instances = known(() =>
      rows<{ connector_instance_id: string; connector_id: string; display_name: string | null; status: string }>(
        "SELECT connector_instance_id, connector_id, display_name, status FROM connector_instances ORDER BY rowid"
      )
    )
    const activeRuns = known(() => rows<{ connector_id: string }>("SELECT connector_id FROM controller_active_runs"))

    // Both reads are needed to say which connectors are in use; with either unknown, the list is unknown.
    const connectors: Known<ConnectorFacts[]> =
      fail(installs) || fail(instances)
        ? unknown(new Error([fail(installs) ? installs.unknown : "", fail(instances) ? instances.unknown : ""].filter(Boolean).join("; ")))
        : [...new Set<string>([...installs.keys(), ...instances.map(row => row.connector_id)])].sort().map(key => {
            const shipped = byKey.get(key)
            const versions = shipped ? publishedVersions(registry, shipped[0], shipped[1]) : []
            const versionOf = (entry: CatalogVersion | null | undefined) => (entry ? { digest: String(entry.digest), version: entry.version ?? null } : null)
            const record = installs.get(key)
            return {
              activeRuns: fail(activeRuns) ? activeRuns : activeRuns.filter(row => row.connector_id === key).length,
              connectionRowsByStatus: instances.filter(row => row.connector_id === key).reduce<Record<string, number>>((counts, row) => ({ ...counts, [row.status]: (counts[row.status] ?? 0) + 1 }), {}),
              connector: key,
              installed: record === undefined ? null : fail(record) ? record : versionOf(record),
              // A connector outside the shipped manifests has no kind and nothing published by the world.
              kind: shipped ? connectorKind(shipped[1]) : null,
              manifestDeclaresSharedSignInApp: shipped ? needsSharedSignInApp(shipped[1]) : false,
              name: String(shipped?.[1].display_name ?? key),
              registryPublishes: { latest: versions[versions.length - 1] ?? null, versions },
              serverCatalogueLatest: fail(snapshot) ? snapshot : versionOf(snapshot?.entries.find(entry => entry.connector_id === key && entry.latest === true)),
              serverPinFileExists: pinned.has(key),
            }
          })

    const alias = new Map(Object.entries(connections).map(([as, id]) => [id, as]))
    const sources: Known<SourceFacts[]> = fail(instances)
      ? instances
      : instances.map(row => {
          const manifest = byKey.get(row.connector_id)?.[1]
          const runs = known(() =>
            rows<RunRow>(
              "SELECT status, terminal_reason, failure_reason, connector_error_json, started_at, completed_at, records_emitted, trigger_kind FROM run_history WHERE connector_instance_id = ? ORDER BY id DESC",
              row.connector_instance_id
            )
          )
          const lastOf = (last: RunRow | undefined) =>
            last
              ? {
                  endedAt: (last.completed_at as string | null) ?? null,
                  message: last.connector_error_json == null ? null : known(() => strict<{ message?: string }>(last.connector_error_json, "the run's error").message ?? null),
                  reason: (last.terminal_reason as string | null) ?? (last.failure_reason as string | null) ?? null,
                  records: (last.records_emitted as number | null) ?? null,
                  startedAt: (last.started_at as string | null) ?? null,
                  status: String(last.status),
                  trigger: (last.trigger_kind as string | null) ?? null,
                }
              : null
          const runShape = (run: RunRow) => ({
            endedAt: (run.completed_at as string | null) ?? null,
            reason: (run.terminal_reason as string | null) ?? (run.failure_reason as string | null) ?? null,
            records: (run.records_emitted as number | null) ?? null,
            startedAt: (run.started_at as string | null) ?? null,
            status: String(run.status),
            trigger: (run.trigger_kind as string | null) ?? null,
          })
          const installedNow = (): Known<boolean> => {
            if (fail(installs)) return installs
            const record = installs.get(row.connector_id)
            return record === undefined ? false : fail(record) ? record : record !== null
          }
          return {
            connector: row.connector_id,
            connectorInstalledNow: installedNow(),
            history: fail(runs) ? runs : runs.slice(0, 50).map(runShape),
            recordsByStream: known(() => Object.fromEntries(rows<{ stream: string; n: number }>("SELECT stream, COUNT(*) AS n FROM records WHERE connector_instance_id = ? GROUP BY stream ORDER BY stream", row.connector_instance_id).map(item => [item.stream, item.n]))),
            id: alias.has(row.connector_instance_id) ? `${alias.get(row.connector_instance_id)}:${row.connector_instance_id}` : row.connector_instance_id,
            kind: manifest ? connectorKind(manifest) : null,
            lastRun: fail(runs) ? runs : lastOf(runs[0]),
            manifestDeclaresSharedSignInApp: manifest ? needsSharedSignInApp(manifest) : false,
            name: row.display_name,
            records: known(() => (rows<{ n: number }>("SELECT COUNT(*) AS n FROM records WHERE connector_instance_id = ?", row.connector_instance_id)[0]?.n ?? 0)),
            runs: fail(runs) ? runs : runs.length,
            schedule: known(() => {
              const schedule = rows<{ enabled: number; interval_seconds: number }>("SELECT enabled, interval_seconds FROM connector_schedules WHERE connector_instance_id = ?", row.connector_instance_id)[0]
              return schedule ? { enabled: schedule.enabled === 1, intervalSeconds: schedule.interval_seconds } : null
            }),
            status: row.status,
          }
        })

    const apps = known(() => {
      const clients = new Map(rows<{ client_id: string; metadata_json: string }>("SELECT client_id, metadata_json FROM oauth_clients").map(row => [row.client_id, known(() => strict<{ client_name?: string | null }>(row.metadata_json, "client metadata").client_name ?? null)]))
      const byClient = new Map<string, { id: string; status: string; sources: Known<string[]>; streams: Known<string[]> }[]>()
      for (const row of rows<{ grant_id: string; client_id: string; status: string; grant_json: string }>("SELECT grant_id, client_id, status, grant_json FROM grants ORDER BY issued_at")) {
        const details = known(() => {
          const grant = strict<StoredGrant>(row.grant_json, `grant ${row.grant_id}`)
          // A grant is one source and its streams (`source`, `streams`); older or batch shapes list details.
          const list = grant.source ? [{ source: grant.source, streams: grant.streams }] : (grant.authorization_details ?? grant.details)
          if (!Array.isArray(list)) throw new Error(`grant ${row.grant_id} names no source`)
          return list as readonly GrantDetail[]
        })
        const list = byClient.get(row.client_id) ?? []
        list.push({
          id: row.grant_id,
          sources: fail(details) ? details : details.map(detail => String(detail?.source?.id ?? "")).filter(Boolean),
          status: row.status,
          streams: fail(details) ? details : details.flatMap(detail => (detail?.streams ?? []).map(stream => String((stream as { readonly name?: string } | null)?.name ?? stream))),
        })
        byClient.set(row.client_id, list)
      }
      return [...byClient].map(([client, grants]) => ({ client, grants, name: clients.get(client) ?? null }))
    })

    const tokens = known(() => {
      const list = rows<{ revoked: number; expires_at: unknown; token_kind: string; client_id: string | null }>("SELECT revoked, expires_at, token_kind, client_id FROM tokens")
      const expired = (row: { expires_at: unknown }) => past(row.expires_at)
      const liveByKind: Record<string, number> = {}
      for (const row of list.filter(item => !item.revoked && !expired(item))) {
        const key = `${row.token_kind}${row.client_id ? ` (${row.client_id})` : ""}`
        liveByKind[key] = (liveByKind[key] ?? 0) + 1
      }
      return {
        expired: list.filter(expired).length,
        revoked: list.filter(row => row.revoked).length,
        rows: list.length,
        liveByKind,
        unrevokedUnexpired: list.filter(row => !row.revoked && !expired(row)).length,
      }
    })

    const password = await asyncKnown(() => ownerGet(request, `${world.asUrl}/owner/password`))
    const providerApps = await asyncKnown(() => ownerGet<{ groups?: readonly ProviderGroup[] }>(request, `${world.asUrl}/_ref/provider-app-config`))
    const deployment = await asyncKnown(() => ownerGet<{ semantic?: unknown; warnings?: readonly (string | { code?: unknown } | null)[] }>(request, `${world.asUrl}/_ref/deployment`))
    const approvals = await asyncKnown(() => ownerGet<{ data?: readonly PendingApproval[] }>(request, `${world.asUrl}/_ref/approvals`))
    // The server's own word on whether each connection's connector can run (the console reads the same list).
    const connectorList = await asyncKnown(() => ownerGet<{ data?: readonly ConnectorSummary[] }>(request, `${world.asUrl}/_ref/connectors?limit=100`))
    const implementationOf = (connectionId: string): Known<string | null> => {
      if (fail(connectorList)) return connectorList
      if (!Array.isArray(connectorList.data)) return unknown(new Error("the answer has no `data` list"))
      const item = (connectorList.data as readonly ConnectorSummary[]).find(entry => entry.connector_instance_id === connectionId || entry.connection_id === connectionId)
      return item ? ((item.connector_implementation?.state as string | undefined) ?? null) : unknown(new Error(`connection ${connectionId} is not in the list`))
    }
    const sourcesNow: Known<readonly SourceFacts[]> = fail(sources) ? sources : sources.map(source => ({ ...source, serverImplementationState: implementationOf(source.id.replace(/^[\w-]+:/, "")) }))

    const callSummary: Record<string, { calls: number; last: string }> = {}
    for (const call of readCalls(world.worldDir)) callSummary[call.dependency] = { calls: (callSummary[call.dependency]?.calls ?? 0) + 1, last: `${call.operation}: ${call.answer}` }

    return {
      apps,
      connectors,
      dependencyCalls: callSummary,
      devices: {
        collectors: known(() => rows<{ display_name: string | null; status: string }>("SELECT display_name, status FROM device_exporters").map(row => ({ name: row.display_name, status: row.status }))),
        ownerSessions: known(() =>
          rows<{ label: string | null; user_agent: string | null; revoked_at: string | null; expires_at: string }>("SELECT label, user_agent, revoked_at, expires_at FROM owner_sessions ORDER BY created_at").map(row => ({
            expiredAtSceneTime: known(() => past(row.expires_at)),
            label: row.label,
            revoked: Boolean(row.revoked_at),
            userAgent: row.user_agent,
          }))
        ),
        pushSubscriptionsNotRevoked: known(() => rows("SELECT id FROM web_push_subscriptions WHERE revoked_at IS NULL").length),
      },
      dials,
      password: {
        ownerChoseMarkerExists: existsSync(join(world.dataDir, "owner-password-owner-set.json")),
        verifierUpdatedAt: known(() => (rows<{ updated_at: number }>("SELECT updated_at FROM owner_password_verifier")[0]?.updated_at ?? null)),
        serverAnswer: password,
      },
      sceneTime: now === null ? unknown(new Error((offset as { unknown: string }).unknown)) : new Date(now).toISOString(),
      serverCatalogue: fail(snapshot) ? snapshot : snapshot ? { entries: snapshot.entries.length, generatedAt: snapshot.generatedAt, lastVerifiedAt: snapshot.fetchedAt } : null,
      signInApps: {
        serverGroups: fail(providerApps)
          ? providerApps
          : Array.isArray(providerApps.groups)
            ? (providerApps.groups as readonly ProviderGroup[]).map(group => ({
                fields: Array.isArray(group.logical_keys)
                  ? (group.logical_keys as NonNullable<ProviderGroup["logical_keys"]>).map(field => ({ configured: field.configured, key: String(field.logical_key) }))
                  : unknown(new Error(`group ${group.identity_group} has no logical_keys list`)),
                group: String(group.identity_group),
              }))
            : unknown(new Error("the answer has no `groups` list")),
        sourcesWhoseManifestDeclaresOne: fail(sources) ? sources : sources.filter(source => source.manifestDeclaresSharedSignInApp).map(source => source.id),
      },
      serverPendingApprovals: fail(approvals)
        ? approvals
        : Array.isArray(approvals.data)
          ? (approvals.data as readonly PendingApproval[]).map(item => ({ client: item.client_name ?? item.client_id ?? null, id: String(item.approval_id ?? item.id) }))
          : unknown(new Error("the answer has no `data` list")),
      sources: sourcesNow,
      storage: {
        semanticBackfillRows: known(() => rows("SELECT 1 FROM semantic_search_backfill_progress").length),
        serverSemantic: fail(deployment) ? deployment : (deployment.semantic ?? unknown(new Error("the answer has no `semantic`"))),
        serverWarnings: fail(deployment)
          ? deployment
          : Array.isArray(deployment.warnings)
            ? (deployment.warnings as NonNullable<typeof deployment.warnings>).map(warning => String((warning as { code?: unknown } | null)?.code ?? warning))
            : unknown(new Error("the answer has no `warnings` list")),
      },
      tokens,
    }
  } finally {
    db.close()
  }
}
