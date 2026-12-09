// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What is so in a world, as short plain sentences for Jev's state: chosen and worded in code from
 * `facts` (world/facts.ts), so a question reads only what it needs (docs: model-jaggedness, "large
 * state full of irrelevant detail"). Dates are compared and counted here, never by the model. An
 * unknown fact is left out, never written as false.
 */

import type { ConnectorFacts, Known, SourceFacts, WorldFacts } from "../world/facts.ts"

type FactsConnector = Pick<ConnectorFacts, "connector" | "name" | "installed" | "serverCatalogueLatest">
type FactsSource = Pick<SourceFacts, "connector" | "status"> & Partial<Pick<SourceFacts, "name" | "serverImplementationState" | "records" | "recordsByStream" | "history" | "lastRun" | "runs" | "schedule" | "manifestDeclaresSharedSignInApp">>
type Warning = string | { readonly code?: string; readonly kind?: string }
type FactsView = {
  readonly apps?: Known<readonly { readonly client: string; readonly name?: Known<string | null> }[]>
  readonly connectors?: Known<readonly FactsConnector[]>
  readonly dials?: Partial<WorldFacts["dials"]>
  readonly password?: { readonly serverAnswer?: unknown }
  readonly sceneTime?: WorldFacts["sceneTime"]
  readonly serverPendingApprovals?: WorldFacts["serverPendingApprovals"]
  readonly signInApps?: Partial<WorldFacts["signInApps"]>
  readonly sources?: Known<readonly FactsSource[]>
  readonly storage?: {
    readonly serverSemantic?: unknown
    readonly serverWarnings?: Known<readonly Warning[]>
  }
  readonly tokens?: WorldFacts["tokens"]
}

const known = <Value>(value: Value): value is Exclude<Value, null | undefined | { readonly unknown: string }> =>
  value !== undefined && value !== null && !(typeof value === "object" && "unknown" in value)

const DIAL_SENTENCES: Record<string, Record<string, string>> = {
  browser: { down: "The remote browser used for signing in to services cannot be reached." },
  catalogue: {
    denied: "The connector catalogue refuses access.",
    down: "The connector catalogue cannot be reached: installing, updating and adding data sources cannot finish now.",
    "install-fails": "Installing a connector from the catalogue fails.",
    refuses: "The connector catalogue answers with an error: installing and updating cannot finish now.",
    slow: "The connector catalogue answers very slowly.",
  },
  password: { desktop: "The sign-in password is kept by the DataConnect desktop app.", "desktop-chosen": "The sign-in password was chosen in the DataConnect desktop app.", env: "The sign-in password is set where DataConnect was installed." },
  provider: { down: "The services data sources sign in to cannot be reached.", rejects: "The services data sources sign in to reject the sign-in details." },
  search: { "model-missing": "The model for search by meaning is not on this computer and downloading it is turned off.", off: "Search by meaning is turned off." },
}

const ago = (iso: string | null | undefined, now: number) => {
  if (!iso) return null
  const ms = now - Date.parse(iso)
  if (!Number.isFinite(ms)) return null
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${Math.max(0, minutes)} minutes ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return hours === 1 ? "1 hour ago" : `${hours} hours ago`
  return `${Math.round(hours / 24)} days ago`
}

export function factsNow(facts: FactsView | null | undefined): string[] {
  const out: string[] = []
  const now = known(facts?.sceneTime) ? Date.parse(facts.sceneTime) : Date.now()
  for (const [dial, value] of Object.entries(facts?.dials ?? {})) {
    const sentence = DIAL_SENTENCES[dial]?.[String(value)]
    if (sentence) out.push(sentence)
  }
  if (facts?.dials?.desktopService === "absent") out.push("The DataConnect desktop app's background service is not running in this world.")
  const connectors = known(facts?.connectors) ? facts.connectors : []
  const byConnector = new Map(connectors.map(item => [item.connector, item]))
  const sources = known(facts?.sources) ? facts.sources : []
  if (known(facts?.sources)) out.push(sources.length ? `There are ${sources.length} data sources.` : "There are no data sources.")
  for (const source of sources) {
    const name = source.name ?? source.connector
    const connector = byConnector.get(source.connector)
    const parts = [`Data source "${name}" (${connector?.name ?? source.connector}) is ${source.status}.`]
    // Only the server's own word says whether the connector can run (an install record alone does not).
    if (known(source.serverImplementationState) && source.serverImplementationState) parts.push(source.serverImplementationState === "not_installed" ? "The server says its connector is not installed." : `The server says its connector is ${String(source.serverImplementationState).replace(/_/g, " ")}.`)
    if (connector && known(connector.installed) && connector.installed && known(connector.serverCatalogueLatest) && connector.serverCatalogueLatest)
      parts.push(connector.installed.digest === connector.serverCatalogueLatest.digest ? "Its connector is up to date." : `Its connector is version ${connector.installed.version}; version ${connector.serverCatalogueLatest.version} is available.`)
    if (known(source.records)) parts.push(`It holds ${source.records} records${known(source.recordsByStream) && Object.keys(source.recordsByStream).length ? ` (${Object.entries(source.recordsByStream).map(([stream, n]) => `${stream}: ${n}`).join(", ")})` : ""}.`)
    const history = known(source.history) ? source.history : known(source.lastRun) && source.lastRun ? [source.lastRun] : []
    if (history.length) {
      const last = history[0]
      parts.push(`Its last sync ${last.status === "succeeded" ? "succeeded" : `ended "${last.status}"${last.reason ? ` (${last.reason})` : ""}`}, ${ago(last.endedAt ?? last.startedAt, now) ?? "at an unknown time"}${last.records != null ? `, with ${last.records} records` : ""}.`)
      if (history.length > 1) {
        const counts = history.reduce<Record<string, number>>((acc, run) => ({ ...acc, [run.status]: (acc[run.status] ?? 0) + 1 }), {})
        parts.push(`Its ${history.length} syncs: ${Object.entries(counts).map(([status, n]) => `${n} ${status}`).join(", ")}.`)
      }
    } else if (known(source.runs)) parts.push("It has never synced.")
    if (known(source.schedule)) parts.push(source.schedule ? (source.schedule.enabled ? "Its schedule is on." : "Its schedule is off.") : "It has no schedule.")
    if (source.manifestDeclaresSharedSignInApp) parts.push("Its connector can use a shared sign-in app.")
    out.push(parts.join(" "))
  }
  for (const connector of connectors) {
    if (sources.some(source => source.connector === connector.connector)) continue
    if (known(connector.installed) && connector.installed) out.push(`The connector for ${connector.name} is installed (version ${connector.installed.version}) and no data source uses it.`)
  }
  const signIn = facts?.signInApps
  if (signIn && known(signIn.sourcesWhoseManifestDeclaresOne)) {
    const declaring = signIn.sourcesWhoseManifestDeclaresOne
    out.push(declaring.length ? `${declaring.length} data source(s) have a connector that can use a shared sign-in app.` : "No data source has a connector that can use a shared sign-in app.")
  }
  if (signIn && known(signIn.serverGroups)) out.push(`${signIn.serverGroups.length} shared sign-in app(s) are set up.`)
  const password = facts?.password as { readonly serverAnswer?: Known<{ readonly source?: string } | null> } | undefined
  if (password && known(password.serverAnswer) && password.serverAnswer?.source) out.push(`The server says the password is kept by: ${password.serverAnswer.source}.`)
  const storage = facts?.storage
  if (storage && known(storage.serverWarnings) && Array.isArray(storage.serverWarnings) && storage.serverWarnings.length)
    out.push(`The server reports storage warnings: ${storage.serverWarnings.map((item: Warning) => (typeof item === "string" ? item : (item.code ?? item.kind ?? JSON.stringify(item)))).join(", ")}.`)
  const semantic = storage?.serverSemantic as { readonly index?: Known<{ readonly state?: string } | null>; readonly backend?: Known<{ readonly available?: boolean } | null> } | undefined
  if (semantic && known(semantic.index) && semantic.index?.state) out.push(`The search-by-meaning index is ${semantic.index.state}.`)
  if (semantic && known(semantic.backend) && semantic.backend && semantic.backend.available === false) out.push("The search-by-meaning model is not available.")
  const tokens = facts?.tokens
  if (tokens && known(tokens) && tokens.liveByKind) {
    const scripts = Object.entries(tokens.liveByKind as Record<string, number>).filter(([kind]) => !/dataconnect-console|connector-runtime/.test(kind))
    out.push(scripts.length ? `Tokens for scripts: ${scripts.map(([kind, n]) => `${n} ${kind}`).join(", ")}.` : "There are no tokens for scripts or tools (only DataConnect's own).")
  }
  const apps = known(facts?.apps) ? facts.apps : []
  if (known(facts?.apps)) out.push(apps.length ? `${apps.length} app(s) are connected: ${apps.map(app => (known(app.name) && app.name) || app.client).join(", ")}.` : "No apps are connected.")
  const approvals = facts?.serverPendingApprovals
  if (Array.isArray(approvals)) out.push(approvals.length ? `${approvals.length} app request(s) wait for the owner.` : "No app requests are waiting.")
  return out
}

export interface FactsByTopic {
  /** About the whole world: outside services, sign-in, storage, tokens, apps. */
  readonly general: readonly string[]
  /** About each data source or connector, by its name as the page shows it. */
  readonly sources: Readonly<Record<string, string>>
}

/**
 * The same sentences, grouped so a question can point at only the facts about the thing a line names
 * (`facts_now.sources["Steam"]`): code does the lookup, so the model does not have to (one hop, not two).
 */
export function factsByTopic(facts: unknown): FactsByTopic {
  const general: string[] = []
  const sources: Record<string, string> = {}
  for (const sentence of factsNow(facts as FactsView | null | undefined)) {
    const name = /^Data source "([^"]+)"/.exec(sentence)?.[1] ?? /^The connector for (.+?) is installed/.exec(sentence)?.[1]
    if (name) sources[name] = sources[name] ? `${sources[name]} ${sentence}` : sentence
    else general.push(sentence)
  }
  return { general, sources }
}
