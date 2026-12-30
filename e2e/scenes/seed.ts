// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Runs a scene's steps against a running stack, the way the owner would:
 * sign in, add sources through the setup routes, answer sign-in prompts,
 * press Sync now, let the scheduler start runs, pause, revoke. The scene
 * connector supplies each run's messages; the server does the rest.
 */

import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import type { APIRequestContext, BrowserContext } from "playwright"
import { sourceStreamRecordCount } from "../../apps/console/src/app/(console)/lib/source-record-count.ts"
import type { Scene, SceneStep, Script } from "./scene-types.ts"
import { type ClientRegistry, registeredClient, rememberClient } from "./client-registry.ts"
import { sceneGrantReturnUri, setupFormDestination } from "./fixture-navigation.ts"
import { isPeopleStep, runPeopleStep } from "./people-steps.ts"
import { SceneError, type Stack } from "./stack.ts"
import { verifiedSceneClient } from "./verified-client.ts"
import { DIAL_APPLIES, parseDial, readDials, withDials, writeDials } from "./world/dials.ts"
import { mintOwnerToken, type OwnerApi, ownerApi } from "./world/owner-api.ts"
import { artifactDigest, type Manifest, type ManifestFieldSchema, publish, readShippedManifests, registryKey } from "./world/registry.ts"

export interface Seeded {
  readonly connections: Record<string, string>
  readonly runs: Record<string, string>
  /** Grant ids by the `as` of a grant step. */
  readonly grants: Record<string, string>
  /** Request URIs and pending approval ids by the `as` of a request step. */
  readonly requests: Record<string, string>
  readonly approvals: Record<string, string>
  readonly pickerQueries: Record<string, string>
  readonly approveRequest: (as: string) => Promise<string>
  readonly readAsApp: (token: string, stream: string) => Promise<void>
  /** Trace ids of the last run of each connection. */
  readonly traces: Record<string, string>
  readonly runStatus: Record<string, string>
  readonly sceneNow: () => number
  /** Invitation tokens by the `as` of an invite step. */
  readonly invites: Record<string, string>
  /** The admin's sign-in name, once an `adminSignInName` step chose it. */
  readonly adminSignInName?: string
  /** A signed-in browser state for a person who joined (by their invitation's `as`). */
  readonly personState: (person: string) => Promise<StorageState>
  /** Close the people's browsers. */
  readonly closePeople: () => Promise<void>
}

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>

const MANIFESTS = "reference-implementation/test/fixtures/shipped-manifests/connectors"
const TERMINAL = new Set(["succeeded", "failed", "cancelled", "abandoned", "surface_failed", "skipped", "partial"])

type ScriptManifest = Pick<Manifest, "streams">
type SetupField = { readonly name: string; readonly secret?: boolean; readonly required?: boolean }
type SeedManifest = Manifest & {
  readonly setup?: { readonly credential_capture: { readonly kind: string; readonly fields?: readonly SetupField[] } }
  readonly source?: { readonly id: string }
}
type RunStatus = { readonly status: string; readonly terminal_reason?: string; readonly failure?: { readonly reason?: string } }
type ClientRegistration = { readonly client_id?: unknown }
type AppApproval = { readonly grant?: { readonly grant_id?: string }; readonly token?: unknown }
type SourceSummary = {
  readonly connection_id: string
  readonly stream_records?: readonly (Parameters<typeof sourceStreamRecordCount>[0] & { readonly stream: string })[]
  readonly collection_report?: readonly { readonly stream: string; readonly collected?: number; readonly coverage_condition: string }[]
  readonly last_run?: { readonly run_id: string; readonly status: string; readonly known_gaps?: readonly { readonly stream: string; readonly reason: string }[] }
}

function manifestFor(stack: Stack, key: string): SeedManifest {
  const sceneFixture = join(stack.codeRoot, "e2e/scenes/fixtures/manifests", `${key}.json`)
  const file = existsSync(sceneFixture) ? sceneFixture : join(stack.codeRoot, MANIFESTS, key, "manifest.json")
  if (!existsSync(file))
    throw new SceneError("scene", `No shipped manifest for "${key}"`, `Pick a key from ${MANIFESTS}/`)
  return JSON.parse(readFileSync(file, "utf8"))
}

function parseOffset(text: string): number {
  const match = /^([+-])(\d+)([mhd])$/.exec(text)
  if (!match) throw new SceneError("scene", `Bad clock step "${text}"`, 'Use a form like "+2h", "-6d" or "+30m"')
  const unit = { d: 86_400_000, h: 3_600_000, m: 60_000 }[match[3] as "d" | "h" | "m"]
  return (match[1] === "-" ? -1 : 1) * Number(match[2]) * unit
}

export async function signIn(context: BrowserContext, stack: Stack, signInName?: string, password = stack.password): Promise<void> {
  if (stack.localRevealProof) {
    await context.addCookies([{ name: "pdpp_owner_credential_reveal", value: stack.localRevealProof, url: stack.baseUrl, httpOnly: true }])
  }
  const page = await context.newPage()
  await page.goto(`${stack.baseUrl}/owner/login?return_to=%2F`)
  // Still signed in: the login page sends the owner on.
  if (new URL(page.url()).pathname.startsWith("/owner/login")) {
    // With more than one person the page also asks whose sign-in this is.
    const name = page.locator("input[name=signInName]")
    if (await name.count()) {
      if (!signInName) throw new SceneError("scene", "The sign-in page asks for a sign-in name and the scene gave none", "Add an adminSignInName step before inviting people")
      await name.fill(signInName)
    }
    await page.locator("input[type=password]").fill(password)
    await Promise.all([page.waitForURL(url => !url.pathname.startsWith("/owner/login")), page.keyboard.press("Enter")])
  }
  await page.close()
}

/** The CSRF pair for a form post: the cookie the sign-in page sets, sent back as `_csrf`. */
async function csrfToken(context: BrowserContext, stack: Stack): Promise<string> {
  await context.request.get(`${stack.asUrl}/owner/login`)
  const token = (await context.cookies()).find(cookie => /(?:^|__Host-)pdpp_owner_csrf$/.test(cookie.name))?.value
  if (!token) throw new SceneError("scene", "The sign-in page set no CSRF cookie", "Check the server's owner sign-in")
  return token
}

async function call(request: APIRequestContext, method: string, url: string, data?: unknown, options: { maxRedirects?: number } = {}) {
  // The consent routes answer a page unless JSON is asked for; the others ignore it.
  const response = await request.fetch(url, { data, headers: { Accept: "application/json" }, method, ...options })
  const text = await response.text()
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    body = text
  }
  return { body, ok: response.ok(), status: response.status() }
}

function must<Body = unknown>(result: { body: unknown; ok: boolean; status: number }, what: string, hint: string): Body {
  if (!result.ok)
    throw new SceneError("scene", `${what} failed (${result.status}): ${JSON.stringify(result.body).slice(0, 400)}`, hint)
  return result.body as Body
}

/** A value of the schema's type, for required fields. */
function sample(schema: ManifestFieldSchema | undefined, seed: string): unknown {
  const type = Array.isArray(schema?.type) ? schema.type.find((t: string) => t !== "null") : schema?.type
  if (schema?.enum) return schema.enum[0]
  if (schema?.format === "date-time") return "2026-11-20T12:00:00.000Z"
  if (schema?.format === "date") return "2026-11-20"
  if (type === "integer" || type === "number") return 1
  if (type === "boolean") return false
  if (type === "array") return []
  if (type === "object") return {}
  return `${seed}`
}

/** What a person would call a record, for a field that names it. Practice titles read like real ones, so a stand-in word cannot hide behind them. */
const PRACTICE_TITLES = [
  "Evening reading list", "Weekend market run", "Harbor ferry timetable", "Studio invoice for November",
  "Winter garden plan", "Library book drop hours", "Saturday trail map", "Family recipe notes",
] as const
const TITLE_FIELDS: ReadonlySet<string> = new Set(["display_name", "headline", "label", "name", "subject", "title"])

/** A practice title for the record of `stream` in the data source `as`; the n-th stream of one source gets a different title. */
function practiceTitle(as: string, stream: number): string {
  let hash = 0
  for (const char of as) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0
  return PRACTICE_TITLES[(hash + stream) % PRACTICE_TITLES.length]!
}

/** One schema-valid record for each of the manifest's first two streams. */
export function autoScript(manifest: ScriptManifest, as: string): Script {
  const messages: Script["messages"][number][] = []
  for (const [streamIndex, stream] of (manifest.streams ?? []).slice(0, 2).entries()) {
    const props = stream.schema?.properties ?? {}
    const data: Record<string, unknown> = {}
    for (const name of stream.schema?.required ?? []) {
      const schema = props[name]
      const type = Array.isArray(schema?.type) ? schema.type.find((t: string) => t !== "null") : schema?.type
      const isTitle = TITLE_FIELDS.has(name) && type === "string" && !schema?.enum && !schema?.format
      data[name] = isTitle ? practiceTitle(as, streamIndex) : sample(schema, `${as}-${name}`)
    }
    const keyFields: string[] = stream.primary_key ?? ["id"]
    for (const name of keyFields) data[name] ??= sample(props[name], `${as}-${name}`)
    const key = keyFields.map(name => String(data[name]))
    messages.push({ data: data as never, key: key.length === 1 ? key[0] : key, stream: stream.name, type: "RECORD" })
  }
  messages.push({ records_emitted: messages.length, status: "succeeded", type: "DONE" } as never)
  return { messages }
}

export async function seedScene(scene: Scene, stack: Stack, adminContext: BrowserContext): Promise<Seeded> {
  // Who acts: the admin, until an `actAs` step hands the steps to a person's own browser.
  let context = adminContext
  let request = context.request
  const connections: Record<string, string> = {}
  const keys: Record<string, string> = {}
  const runs: Record<string, string> = {}
  const fileUploads: Record<string, string> = {}
  const runStatus: Record<string, string> = {}
  const registered = new Set<string>()
  let offset = 0
  let queued = 0
  const db = () => new DatabaseSync(stack.dbPath)
  // A checkout with world seams runs the real install service against the world's registry.
  const worldSeams = (existsSync(join(stack.codeRoot, "reference-implementation/test/helpers/world-seams.ts")) || existsSync(join(stack.codeRoot, "reference-implementation/server/world-seams.ts")))
  let api: OwnerApi | null = null
  const owner = async () => (api ??= ownerApi(stack.rsUrl, await mintOwnerToken(request, stack.asUrl)))
  // Live dials describe the world when it is looked at. Its past (the steps) ran with every
  // dependency answering, unless a `dial` step says otherwise; boot dials hold from the start.
  const liveDialsAtEnd = readDials(stack.worldDir)
  writeDials(stack.worldDir, withDials(liveDialsAtEnd, { browser: "ok", catalogue: "ok", provider: "ok" }))

  /** Before a restart: let the server finish indexing what the steps added (at most 20 s), as a person's server would have. */
  async function settleIndexing() {
    for (let attempt = 0; attempt < 80; attempt++) {
      const handle = db()
      const counts = (() => {
        try {
          return handle.prepare("SELECT (SELECT COUNT(*) FROM semantic_search_meta) AS meta, (SELECT COUNT(*) FROM semantic_search_backfill_progress) AS pending, (SELECT COUNT(*) FROM records) AS records").get() as { meta: number; pending: number; records: number }
        } catch {
          return { meta: 0, pending: 0, records: 0 }
        } finally {
          handle.close()
        }
      })()
      if (counts.records === 0 || (counts.meta > 0 && counts.pending === 0)) return
      await delay(250)
    }
  }

  /** Publish the versions, then install each connector's `installed` version through the owner install route. */
  async function installCatalog(entries: Extract<SceneStep, { catalog: unknown }>["catalog"]) {
    const manifests = readShippedManifests(stack.codeRoot)
    const unknown = entries.filter(entry => !manifests.has(entry.connector))
    if (unknown.length) throw new SceneError("scene", `No shipped manifest for ${unknown.map(entry => entry.connector).join(", ")}`, `Pick keys from ${MANIFESTS}/`)
    publish(
      stack.worldDir,
      Object.fromEntries(entries.map(entry => [entry.connector, { versions: [...new Set([entry.installed, entry.available])] }]))
    )
    for (const entry of entries) {
      const key = registryKey(manifests.get(entry.connector)!)
      // An install is the admin's own write: their session and the CSRF pair, never the owner bearer.
      await request.get(`${stack.asUrl}/owner/login`)
      const csrf = (await context.cookies()).find(cookie => cookie.name === "pdpp_owner_csrf")?.value ?? ""
      const response = await request.post(`${stack.rsUrl}/v1/owner/connector-install/install`, {
        data: { connector_id: key, digest: artifactDigest(key, entry.installed) },
        headers: { "x-pdpp-csrf": csrf },
      })
      const result = { body: await response.json().catch(() => null), status: response.status() }
      if (result.status !== 201)
        throw new SceneError("scene", `Installing ${entry.connector}@${entry.installed} failed (${result.status}): ${JSON.stringify(result.body).slice(0, 400)}`, "Check the world's catalogue dial and the server log")
    }
  }
  // Scenes name connectors by their manifest directory ("anthropic_live"); the server and its routes
  // use the manifest's connector_key ("anthropic-live").
  const opKey = (name: string) => String(manifestFor(stack, name).connector_key ?? name)
  const queueDir = (key: string) => join(stack.dataDir, "scene-queue", opKey(key))

  async function register(key: string) {
    if (registered.has(key)) return
    const manifest = manifestFor(stack, key)
    let response = await fetch(`${stack.asUrl}/connectors`, {
      body: JSON.stringify(manifest),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    })
    // Once the server has an outside address or more than one person, registering takes the admin's session.
    if (response.status === 401) {
      const answer = await adminContext.request.post(`${stack.asUrl}/connectors`, {
        data: manifest,
        headers: { "x-pdpp-csrf": await csrfToken(adminContext, stack) },
      })
      response = new Response(await answer.text(), { status: answer.status() })
    }
    if (![200, 201, 409].includes(response.status))
      throw new SceneError("scene", `Registering ${key} failed (${response.status}): ${await response.text()}`, "Check the manifest key")
    registered.add(key)
  }

  async function enqueue(key: string, script: Script) {
    await mkdir(queueDir(key), { recursive: true })
    queued++
    await writeFile(join(queueDir(key), `${String(queued).padStart(4, "0")}.json`), JSON.stringify(script))
  }

  /** Answer prompts and wait until the run ends, holds, or waits for the person. */
  async function drive(key: string, runId: string, script: Script): Promise<string> {
    const answered = new Set<string>()
    const leave = Object.entries(script.answers ?? {}).filter(([, how]) => how === "leave").map(([id]) => id)
    const holds = script.messages.some(message => message.type === "_hold")
    for (let attempt = 0; attempt < 300; attempt++) {
      const status = must<RunStatus>(await call(request, "GET", `${stack.asUrl}/_ref/runs/${encodeURIComponent(runId)}`), "Reading the run", "Check the server log")
      if (TERMINAL.has(status.status)) return status.status
      if (holds && existsSync(join(queueDir(key), "held"))) return "held"
      const timeline = JSON.stringify(
        must(await call(request, "GET", `${stack.asUrl}/_ref/runs/${encodeURIComponent(runId)}/timeline`), "Reading the run timeline", "Check the server log")
      )
      const ended = /"event_type":"run\.(completed|failed|cancelled|abandoned)"/.exec(timeline)
      if (ended) {
        const final = must<RunStatus>(await call(request, "GET", `${stack.asUrl}/_ref/runs/${encodeURIComponent(runId)}`), "Reading the run", "")
        const reason = final.terminal_reason ?? final.failure?.reason
        return `${final.status ?? ended[1]}${reason ? `:${reason}` : ""}`
      }
      for (const message of script.messages) {
        if (message.type !== "INTERACTION") continue
        const id = String((message as { request_id?: string }).request_id)
        if (answered.has(id) || !timeline.includes(id) || !timeline.includes("run.assistance_requested")) continue
        if (leave.includes(id)) return "waiting_for_owner"
        const how = script.answers?.[id] ?? "success"
        must(
          await call(request, "POST", `${stack.asUrl}/_ref/runs/${encodeURIComponent(runId)}/interaction`, { interaction_id: id, status: how }),
          `Answering ${id}`,
          "Check the INTERACTION kind is declared in the manifest's human_interaction"
        )
        answered.add(id)
      }
      await delay(200)
    }
    const last = must(await call(request, "GET", `${stack.asUrl}/_ref/runs/${encodeURIComponent(runId)}/timeline`), "Reading the run timeline", "")
    const events = JSON.stringify(last).match(/"event_type":"[^"]+"/g)?.join(" ") ?? JSON.stringify(last).slice(0, 600)
    throw new SceneError("scene", `Run ${runId} did not finish; events: ${events}`, "End the script with DONE, or add {type:'_hold'} for a run that is still going")
  }

  async function draft(step: Extract<SceneStep, { draft: string }>) {
    await register(step.draft)
    const body = must<{ connection_id: string }>(
      await call(request, "POST", `${stack.asUrl}/_ref/connectors/${opKey(step.draft)}/draft-connection`, {
        setup_fields: step.fields ?? {},
        ...(step.displayName ? { display_name: step.displayName } : {}),
      }),
      `Adding ${step.draft}`,
      "Only static-secret connectors have a draft step"
    )
    connections[step.as] = body.connection_id
    keys[step.as] = step.draft
  }

  async function fileUpload(step: Extract<SceneStep, { fileUpload: unknown }>["fileUpload"]) {
    const connectionId = connections[step.on]
    if (!connectionId) throw new SceneError("scene", "The upload has no source", "Add a draft or a source first")
    const url = `${stack.asUrl}/_ref/connections/${connectionId}/file-upload`
    const bytes = Buffer.from(step.text)
    const { id } = must<{ id: string }>(await call(request, "POST", url, {
      files: [{ path: step.name, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }],
    }), "Preparing the file upload", "Use a source with a file input")
    const part = await request.post(`${url}/${id}/chunk?index=0&offset=0`, {
      data: bytes.subarray(0, step.prefixBytes ?? bytes.length), headers: { "content-type": "application/vnd.pdpp.manual-upload" },
    })
    must({ body: await part.json(), ok: part.ok(), status: part.status() }, "Sending a file part", "Check the upload status")
    if (step.fields) {
      must(await call(request, "POST", `${url}/${id}/submit`, { fields: step.fields }), "Saving the files", "Check the connector's declared fields")
      fileUploads[step.on] = id
    }
  }

  async function connect(step: Extract<SceneStep, { connect: string }>) {
    const key = step.connect
    await register(key)
    const manifest = manifestFor(stack, key)
    const first = step.first === "auto" ? autoScript(manifest, step.as) : step.first
    await enqueue(key, first)
    let runId: string | undefined
    let connectionId: string
    if (manifest.setup?.modality === "static_secret") {
      const capture = manifest.setup.credential_capture
      const fields = capture.fields ?? []
      const setupFields = Object.fromEntries(
        fields.filter(f => !f.secret && (step.fields?.[f.name] || f.required)).map(f => [f.name, step.fields?.[f.name] ?? `scene-${step.as}`])
      )
      const draft = must<{ connection_id: string }>(
        await call(request, "POST", `${stack.asUrl}/_ref/connectors/${opKey(key)}/draft-connection`, {
          setup_fields: setupFields,
          ...(step.displayName ? { display_name: step.displayName } : {}),
        }),
        `Adding ${key}`,
        "Give every required non-secret field in `fields`"
      )
      connectionId = draft.connection_id
      const secretFields = fields.filter(f => f.secret)
      // One secret field is sent as its bare value; several as one JSON object.
      const typed = (name: string) =>
        (typeof step.secret === "object" ? step.secret[name] : undefined) ?? step.fields?.[name] ?? "scene-secret-value-0000000000"
      const secret =
        typeof step.secret === "string"
          ? step.secret
          : secretFields.length === 1
            ? typed(secretFields[0].name)
            : JSON.stringify(Object.fromEntries(secretFields.map(f => [f.name, typed(f.name)])))
      const captured = must<{ auto_resume?: { confirming_run?: { run_id: string } } }>(
        await call(request, "POST", `${stack.asUrl}/_ref/connections/${connectionId}/static-secret-credential`, {
          credential_kind: capture.kind,
          secret,
          ...(Object.keys(setupFields).length ? { setup_fields: setupFields } : {}),
        }),
        `Saving the sign-in for ${key}`,
        "Check `secret` matches the manifest's credential fields"
      )
      runId = captured.auto_resume?.confirming_run?.run_id
      if (!runId) throw new SceneError("scene", `Saving the sign-in for ${key} started no first sync`, "Check the connector's setup")
    } else {
      const started = must<{ run_id: string }>(await call(request, "POST", `${stack.asUrl}/_ref/connectors/${opKey(key)}/run`, {}), `Starting ${key}`, "Check the connector key")
      runId = started.run_id
      const row = db().prepare("SELECT connector_instance_id FROM run_history WHERE run_id = ?").get(runId) as { connector_instance_id?: string } | undefined
      connectionId =
        row?.connector_instance_id ??
        ((db().prepare("SELECT connector_instance_id FROM connector_instances WHERE connector_id = ? ORDER BY rowid DESC").get(opKey(key)) as { connector_instance_id: string } | undefined)?.connector_instance_id as string)
    }
    connections[step.as] = connectionId
    keys[step.as] = key
    runs[step.as] = runId
    runStatus[step.as] = await drive(key, runId, first)
    if (step.displayName && manifest.setup?.modality !== "static_secret")
      must(await call(request, "PATCH", `${stack.asUrl}/_ref/connections/${connectionId}`, { display_name: step.displayName }), "Renaming", "")
  }

  async function run(step: Extract<SceneStep, { run: string }>) {
    const connectionId = connections[step.run]
    const key = keys[step.run]
    if (!connectionId) throw new SceneError("scene", `Unknown connection "${step.run}"`, "Add it with a connect step first")
    await enqueue(key, step.script)
    let runId: string
    if (step.via !== "schedule") {
      const uploadId = fileUploads[step.run]
      const input = step.via === "setup" ? { run_admission: "setup" }
        : uploadId ? { run_admission: "setup", source_file_upload_id: uploadId } : {}
      runId = must<{ run_id: string }>(await call(request, "POST", `${stack.asUrl}/_ref/connections/${connectionId}/run`, input), "Sync now", "Is the connection paused or revoked?").run_id
    } else {
      const manifest = manifestFor(stack, key)
      const interval = Math.max(manifest.capabilities?.refresh_policy?.minimum_interval_seconds ?? 3600, 300)
      const before = new Set(
        (db().prepare("SELECT run_id FROM run_history WHERE connector_instance_id = ?").all(connectionId) as { run_id: string }[]).map(row => row.run_id)
      )
      await setOffset(offset + (interval + 120) * 1000)
      must(
        await call(request, "PUT", `${stack.asUrl}/_ref/connections/${connectionId}/schedule`, { enabled: true, interval_seconds: interval }),
        "Turning on the schedule",
        "Only background-safe connectors can be scheduled (refresh_policy.interaction_posture none)"
      )
      runId = ""
      for (let attempt = 0; attempt < 400 && !runId; attempt++) {
        const rows = db().prepare("SELECT run_id FROM run_history WHERE connector_instance_id = ? AND scheduler_managed = 1").all(connectionId) as { run_id: string }[]
        runId = rows.map(row => row.run_id).find(id => !before.has(id)) ?? ""
        if (!runId) await delay(250)
      }
      if (!runId) throw new SceneError("scene", "The scheduler did not start a run", "Check the connector's refresh policy allows background runs")
    }
    runs[step.run] = runId
    runStatus[step.run] = await drive(key, runId, step.script)
  }

  async function deleteSceneRecord({ on, stream, key }: Extract<SceneStep, { deleteSceneRecord: unknown }>["deleteSceneRecord"]) {
    const connectionId = connections[on]
    const connectorId = keys[on]
    if (!connectionId || !connectorId) throw new SceneError("scene", "Cannot delete a record until its scene connection exists", "")
    for (const address of [stack.asUrl, stack.rsUrl]) {
      const url = new URL(address)
      if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
        throw new SceneError("scene", "Scene record deletion requires a local disposable stack", "")
    }
    const path = `/v1/streams/${encodeURIComponent(stream)}/records/${encodeURIComponent(key)}`
    const readQuery = new URLSearchParams({ connector_id: connectorId, instance_id: connectionId })
    const deleteQuery = new URLSearchParams({ connector_id: connectorId, connector_instance_id: connectionId })
    const ownerCalls = await owner()
    // The DELETE can succeed for an already-absent record; require a real read of this exact seeded record first.
    await ownerCalls.get(`${path}?${readQuery}`)
    const result = await ownerCalls.send("DELETE", `${path}?${deleteQuery}`)
    if (result.status !== 204) throw new SceneError("scene", `Deleting the seeded record returned ${result.status}`, "")
  }

  async function expectSceneGapAtZero({ on, stream, reason }: Extract<SceneStep, { expectSceneGapAtZero: unknown }>["expectSceneGapAtZero"]) {
    const connectionId = connections[on]
    const runId = runs[on]
    if (!connectionId || !runId) throw new SceneError("scene", "The expected gap needs a seeded connection and run", "")
    let observed = "No source summary"
    for (let attempt = 0; attempt < 40; attempt++) {
      const result = await call(request, "GET", `${stack.asUrl}/_ref/connectors?connection=${encodeURIComponent(connectionId)}`)
      const source = must<{ data?: readonly SourceSummary[] }>(result, "Reading the source summary", "").data?.find((row: { connection_id: string }) => row.connection_id === connectionId)
      const count = source?.stream_records?.find((row: { stream: string }) => row.stream === stream)
      const report = source?.collection_report?.find((row: { stream: string }) => row.stream === stream)
      const run = source?.last_run
      const hasReason = Array.isArray(run?.known_gaps) && run.known_gaps.some((gap: { stream: string; reason: string }) => gap.stream === stream && gap.reason === reason)
      const held = count ? sourceStreamRecordCount(count) : null
      observed = JSON.stringify({ held, state: count?.count_state ?? null, coverage: report?.coverage_condition, runStatus: run?.status, hasReason })
      if (run?.run_id === runId && run.status === "succeeded" && hasReason && held === 0 &&
          report?.collected === 0 && ["retryable_gap", "terminal_gap", "gaps", "partial"].includes(report.coverage_condition)) return
      await delay(50)
    }
    throw new SceneError("scene", `Expected a succeeded run with a ${reason} gap and a measured zero for ${stream}: ${observed}`, "")
  }

  async function form(step: Extract<SceneStep, { form: unknown }>["form"]) {
    await register(step.connector)
    await enqueue(step.connector, step.first)
    const connectorId = opKey(step.connector)
    const page = await context.newPage()
    try {
      using database = db()
      await page.goto(`${stack.baseUrl}${step.path}`, { waitUntil: "networkidle" })
      for (const [label, value] of Object.entries(step.fill)) await page.getByLabel(label, { exact: false }).first().fill(value)
      if (step.file) {
        const { name, mimeType, text } = step.file
        await page.locator('input[type="file"]').setInputFiles({ buffer: Buffer.from(text), mimeType, name })
      }
      const previousRuns = new Set(database.prepare("SELECT run_id FROM run_history WHERE connector_id = ?")
        .all(connectorId).map(row => row.run_id))
      await Promise.all([
        page.waitForURL(url => !url.pathname.startsWith(step.path.split("?")[0]!), { timeout: 30_000 }),
        page.getByRole("button", { name: step.button }).click(),
      ])
      await page.waitForLoadState("networkidle").catch(() => null)
      // Only the first-sync or sign-in routes can finish a form step (fixture-navigation.ts); the run they show must be
      // the one this submit started, for this connector.
      const destination = setupFormDestination(page.url(), stack.baseUrl)
      if (!destination) throw new SceneError("scene", `After the form the page was ${page.url()}, not a first-sync or sign-in page`, "Check the button label and that every required field is in `fill`")
      const expectedConnection = destination.kind === "connection" ? destination.id : null
      const expectedRun = destination.kind === "run" ? destination.id : new URL(page.url()).searchParams.get("run_id")
      if (expectedRun && previousRuns.has(expectedRun)) {
        throw new SceneError("scene", `The form opened run ${expectedRun}, which already existed before submitting`, "The first-sync page must open the run started by this form")
      }
      const runById = database.prepare("SELECT run_id, connector_instance_id, connector_id FROM run_history WHERE run_id = ?")
      const runsForConnection = database.prepare("SELECT run_id, connector_instance_id, connector_id FROM run_history WHERE connector_instance_id = ? AND connector_id = ? ORDER BY rowid DESC")
      for (let attempt = 0; attempt < 100; attempt++) {
        const run = expectedRun
          ? runById.get(expectedRun)
          : runsForConnection.all(expectedConnection, connectorId).find(row => row.run_id && !previousRuns.has(row.run_id))
        if (run) {
          if (run.connector_id !== connectorId || (expectedConnection && run.connector_instance_id !== expectedConnection)) {
            throw new SceneError("scene", `Run ${run.run_id} does not belong to the submitted connector or its connection`, "Check the first-sync destination")
          }
          const runId = String(run.run_id)
          connections[step.as] = String(run.connector_instance_id)
          keys[step.as] = step.connector
          runs[step.as] = runId
          runStatus[step.as] = await drive(step.connector, runId, step.first)
          return
        }
        await delay(250)
      }
      throw new SceneError("scene", "The submitted form started no matching first sync", "Check the connector's setup and first-sync destination")
    } finally {
      await page.close()
    }
  }

  async function approve(requestUri: string, webReturn = false) {
    const origin = stack.baseUrl
    // A web-return fixture is metadata only. A surprising redirect must fail the fixture, not be followed.
    const options = webReturn ? { maxRedirects: 0 } : undefined
    const review = must<{ approval_review_revision?: unknown }>(
      await call(request, "POST", `${origin}/consent/review`, { request_uri: requestUri }, options),
      "The owner's review of the request",
      "Is the owner signed in?"
    )
    const approved = must<AppApproval>(
      await call(request, "POST", `${origin}/consent/approve`, { approval_review_revision: review.approval_review_revision, confirm_reviewed_decision: "1", request_uri: requestUri }, options),
      "The owner's approval",
      "The review revision must match"
    )
    return approved
  }

  async function readAsApp(token: string, stream: string) {
    const url = `/v1/streams/${encodeURIComponent(stream)}/records`
    const response = await fetch(`${stack.rsUrl}${url}`, { headers: { Authorization: `Bearer ${token}` } })
    if (!response.ok) throw new SceneError("scene", `App read answered ${response.status}`, "Check the scene app's grant and stream")
    const body = await response.json() as { data?: unknown[] }
    if (!body.data?.length) throw new SceneError("scene", "App read returned no records", "Give the scene's app a stream with records")
  }

  const grants: Record<string, string> = {}
  const clients: Record<string, string> = {}
  const registeredByName: ClientRegistry<{ client_id?: unknown }> = new Map()
  async function grant(step: Extract<SceneStep, { grant: unknown }>["grant"]) {
    await register(step.source)
    const sourceId = manifestFor(stack, step.source).source?.id
    if (!sourceId) throw new SceneError("scene", `The manifest for ${step.source} has no source id`, "Use a shipped manifest with a `source`")
    const origin = stack.baseUrl
    const webReturn = step.returnTarget === "web"
    const options = webReturn ? { maxRedirects: 0 } : undefined
    // A real app that asks again keeps its client registration; `sameClient` reuses the one this scene made for the name
    // and fails when there is not exactly one (client-registry.ts).
    let client: { client_id?: unknown }
    if (step.sameClient) {
      client = registeredClient(registeredByName, step.client)
    } else {
      client = must<ClientRegistration>(
        await call(request, "POST", `${origin}/oauth/register`, { client_name: step.client, grant_types: ["authorization_code"], redirect_uris: [sceneGrantReturnUri(step.returnTarget)], token_endpoint_auth_method: "none" }, options),
        `Registering the app ${step.client}`,
        "The scripted client uses dynamic registration"
      )
      rememberClient(registeredByName, step.client, client)
    }
    const instanceIds = step.allConnections
      ? Object.entries(connections).filter(([name]) => keys[name] === step.source).map(([, id]) => id)
      : undefined
    const pushed = must<{ request_uri?: unknown }>(
      await call(request, "POST", `${origin}/oauth/par`, {
        authorization_details: [{ access_mode: "continuous", purpose_code: "https://pdpp.dev/purpose/personalization", source: { id: sourceId }, streams: step.streams.map(name => ({ name, fields: ["*"], instance_ids: instanceIds })), type: "https://pdpp.dev/data-access" }],
        client_id: client.client_id,
      }, options),
      `The app's request for ${step.source}`,
      "The source id is the manifest's `source.id`; the streams must exist in the manifest"
    )
    const approved = await approve(String(pushed.request_uri), webReturn)
    grants[step.as] = String(approved.grant?.grant_id ?? "")
    clients[step.as] = String(client.client_id)
    if (!grants[step.as]) throw new SceneError("scene", "The approval returned no grant", "Check the consent response")
    if (step.readStream) await readAsApp(String(approved.token), step.readStream)
  }

  const requests: Record<string, string> = {}
  const approvals: Record<string, string> = {}
  const pickerQueries: Record<string, string> = {}
  const localApprovalRedirect = "http://127.0.0.1:9/callback"
  // Public OAuth fixture metadata. These scenes stop at the authorization page
  // and never complete a grant or load the callback.
  const chatgptApprovalRedirect = "https://chatgpt.com/connector_platform_oauth_redirect"
  async function registerApprovalApp(clientName: string, redirectUri = localApprovalRedirect) {
    return must<ClientRegistration>(
      await call(request, "POST", `${stack.baseUrl}/oauth/register`, { client_name: clientName, grant_types: ["authorization_code"], redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
      `Registering the app ${clientName}`,
      "The scripted client uses dynamic registration"
    )
  }

  async function pendingRequest(step: Extract<SceneStep, { request: unknown }>["request"]) {
    const client = step.verifiedDomain ? verifiedSceneClient : await registerApprovalApp(step.client)
    const details = []
    for (const entry of step.extra ? [step, step.extra] : [step]) {
      await register(entry.source)
      const sourceId = manifestFor(stack, entry.source).source?.id
      details.push({
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        source: { id: sourceId },
        streams: entry.streams.map(name => {
          const instances = entry.accounts?.map(as => connections[as])
          const time_range = entry.since ? { since: entry.since } : undefined
          return { name, fields: ["*"], instance_ids: instances, time_range }
        }),
        type: "https://pdpp.dev/data-access",
      })
    }
    const pushed = must<{ request_uri?: unknown }>(
      await call(request, "POST", `${stack.baseUrl}/oauth/par`, {
        authorization_details: details,
        client_id: client.client_id,
      }),
      `The app's request for ${step.source}`,
      "The source id is the manifest's `source.id`; the streams must exist in the manifest"
    )
    requests[step.as] = String(pushed.request_uri)
    if (step.review) {
      must(await call(request, "POST", `${stack.baseUrl}/consent/review`, {
        ...(step.extra ? { approved_source_indexes: details.map((_, index) => index) } : {}),
        request_uri: pushed.request_uri,
      }), "Reviewing the staged request", "The same frozen request is kept for each picture")
    }
    const pending = must<{ data?: readonly { approval_id?: unknown }[]; approvals?: readonly { approval_id?: unknown }[] }>(await call(request, "GET", `${stack.asUrl}/_ref/approvals`), "Reading pending approvals", "")
    const list = pending?.data ?? pending?.approvals ?? []
    const mine = list.find(item => JSON.stringify(item).includes(String(client.client_id))) ?? list[list.length - 1]
    if (mine?.approval_id) approvals[step.as] = String(mine.approval_id)
  }

  async function pendingPicker(step: Extract<SceneStep, { picker: unknown }>["picker"]) {
    const redirect_uri = step.returnTarget === "chatgpt" ? chatgptApprovalRedirect : localApprovalRedirect
    // Even a broken authorization exchange must not navigate an external callback in CI.
    if (step.returnTarget === "chatgpt")
      await adminContext.route(url => url.origin === "https://chatgpt.com", route => route.abort("blockedbyclient"))
    const client = await registerApprovalApp(step.client, redirect_uri)
    pickerQueries[step.as] = new URLSearchParams({
      client_id: String(client.client_id),
      code_challenge: createHash("sha256").update("scene-picker-verifier".repeat(3)).digest("base64url"),
      code_challenge_method: "S256",
      redirect_uri,
      response_type: "code",
      scope: "mcp",
    }).toString()
  }

  async function revokeGrant(name: string) {
    const clientId = clients[name]
    if (!clientId) throw new SceneError("scene", `Unknown grant "${name}"`, "Add it with a grant step first")
    const action = "disconnect_client"
    const review = must(await call(request, "GET", `${stack.asUrl}/_ref/access-endings/review?action=${action}&client_id=${encodeURIComponent(clientId)}`), "Reading the app's access", "")
    const dispositions = Object.fromEntries((review.grants as { grant_id: string }[]).map((grant) => [grant.grant_id, "keep"]))
    must(await call(request, "POST", `${stack.asUrl}/_ref/access-endings`, { action, client_id: clientId, dispositions }), "Removing the app's access", "")
  }

  const invites: Record<string, string> = {}
  const people: Record<string, { context: BrowserContext; signInName: string; password: string }> = {}
  let adminSignInName: string | undefined
  /** A people route that takes the admin's session and the CSRF pair. */
  async function adminPost<Body = unknown>(path: string, data: Record<string, unknown>, what: string, hint: string) {
    const _csrf = await csrfToken(adminContext, stack)
    return must<Body>(await call(adminContext.request, "POST", `${stack.asUrl}${path}`, { ...data, _csrf }), what, hint)
  }
  async function accept(step: Extract<SceneStep, { accept: unknown }>["accept"]) {
    const token = invites[step.invite]
    if (!token) throw new SceneError("scene", `Unknown invitation "${step.invite}"`, "Add an invite step first")
    // The invited person's own browser: signed out until joining signs them in.
    const browser = adminContext.browser()
    if (!browser) throw new SceneError("scene", "The admin's browser context has no browser", "Seed with a context from browser.newContext()")
    const person = await browser.newContext()
    const _csrf = await csrfToken(person, stack)
    const preview = must<{ name?: string }>(await call(person.request, "POST", `${stack.asUrl}/owner/invite/preview`, { _csrf, token }), "Opening the invitation", "Was it used, cancelled or expired?")
    must(
      await call(person.request, "POST", `${stack.asUrl}/owner/invite/accept`, { _csrf, name: step.name ?? preview.name, password: step.password, signInName: step.signInName, token }),
      `Joining as ${step.signInName}`,
      "The password must be long enough and not a common one; the sign-in name must be free"
    )
    people[step.invite] = { context: person, password: step.password, signInName: step.signInName }
  }
  async function personAccess(step: Extract<SceneStep, { personAccess: unknown }>["personAccess"]) {
    const person = people[step.person]
    if (!person) throw new SceneError("scene", `Unknown person "${step.person}"`, "Add an accept step first")
    const listed = must<{ people: { id: string; signInName: string | null }[] }>(await call(adminContext.request, "GET", `${stack.asUrl}/owner/people?view=management`), "Reading People", "Is the admin signed in?")
    const id = (listed.people as { id: string; signInName: string | null }[]).find(entry => entry.signInName === person.signInName)?.id
    if (!id) throw new SceneError("scene", `People does not list ${person.signInName}`, "Check the accept step")
    await adminPost(`/owner/people/${encodeURIComponent(id)}/access`, { action: step.action }, `${step.action} ${person.signInName}`, "Only an active person can be paused or removed")
  }

  async function setOffset(next: number) {
    offset = next
    await writeFile(stack.clockFile, JSON.stringify({ offsetMs: offset }))
    await delay(250)
  }

  for (const step of scene.steps) {
    if (isPeopleStep(step)) await runPeopleStep(step, request, stack)
    else if ("adminSignInName" in step) {
      await adminPost("/owner/people/first-invite", { name: step.adminDisplayName, signInName: step.adminSignInName }, "The check before a first invitation", "Every data source and record must belong to the admin")
      adminSignInName = step.adminSignInName
      // Signed out by the change? Sign in again with the new name, as the admin would.
      await signIn(adminContext, stack, adminSignInName)
    }
    else if ("invite" in step) {
      const made = await adminPost<{ link?: string }>("/owner/people/invites", { name: step.invite.name }, `Inviting ${step.invite.name}`, "Add an adminSignInName step first")
      const token = new URLSearchParams(new URL(String(made.link)).hash.slice(1)).get("token")
      if (!token) throw new SceneError("scene", "The invitation link has no token", "Check the invite response")
      invites[step.invite.as] = token
    }
    else if ("accept" in step) await accept(step.accept)
    else if ("personAccess" in step) await personAccess(step.personAccess)
    else if ("actAs" in step) {
      const next = step.actAs === "admin" ? adminContext : people[step.actAs]?.context
      if (!next) throw new SceneError("scene", `Unknown person "${step.actAs}"`, "Add an accept step first")
      context = next
      request = next.request
      api = null
    }
    else if ("connect" in step) await connect(step)
    else if ("draft" in step) await draft(step)
    else if ("fileUpload" in step) await fileUpload(step.fileUpload)
    else if ("register" in step) for (const key of step.register) await register(key)
    else if ("uninstall" in step) {
      const key = keys[step.uninstall]
      if (!key) throw new SceneError("scene", `Unknown connection "${step.uninstall}"`, "Add it with a connect step first")
      await mkdir(queueDir(key), { recursive: true })
      await writeFile(join(queueDir(key), "uninstalled"), "")
    }
    else if ("damageInstalledFiles" in step) {
      const { connector, version } = step.damageInstalledFiles
      const key = registryKey(manifestFor(stack, connector))
      const entrypoint = join(stack.dataDir, "connectors", key, artifactDigest(key, version), "dist", "collection-profile.mjs")
      await writeFile(entrypoint, "// Damaged scene entrypoint\n", { flag: "r+" })
    }
    else if ("form" in step) await form(step.form)
    else if ("grant" in step) await grant(step.grant)
    else if ("enableEarlyFeature" in step) {
      const page = await context.newPage()
      try {
        await page.goto(`${stack.baseUrl}/settings`, { waitUntil: "networkidle" })
        const feature = page.getByRole("switch", { name: step.enableEarlyFeature })
        if ((await feature.getAttribute("aria-checked")) !== "true") await feature.click()
        // The switch shows on only after the server saved it; wait for that before the scene goes on.
        await page.getByRole("switch", { checked: true, name: step.enableEarlyFeature }).waitFor()
      } finally {
        await page.close()
      }
    }
    else if ("skipSetup" in step) {
      const page = await context.newPage()
      try {
        await page.goto(`${stack.baseUrl}/`, { waitUntil: "networkidle" })
        await page.getByRole("button", { name: "Skip setup", exact: true }).click()
        await page.getByRole("heading", { name: "Home", exact: true }).waitFor()
      } finally {
        await page.close()
      }
    }
    else if ("request" in step) await pendingRequest(step.request)
    else if ("approveRequest" in step) {
      if (!approvals[step.approveRequest]) throw new SceneError("scene", "No owner-visible approval for the staged request", "Review the request before approving it in the scene setup")
      await approveRequest(step.approveRequest)
    }
    else if ("picker" in step) await pendingPicker(step.picker)
    else if ("providerApp" in step) {
      const url = `${stack.asUrl}/_ref/provider-app-config`
      const { group, values } = step.providerApp
      const hint = "A connector that declares this provider_identity_group must be registered first"
      // A save names the sign-in address that the settings showed, as the page does.
      const shown = must<{ sign_in_version: string | null }>(await call(request, "GET", `${url}?identity_group=${encodeURIComponent(group)}`), `Reading the sign-in app ${group}`, hint)
      must(await call(request, "POST", url, { identity_group: group, sign_in_version: shown.sign_in_version, values }), `Saving the sign-in app ${group}`, hint)
    }
    else if ("revokeGrant" in step) await revokeGrant(step.revokeGrant)
    else if ("run" in step) await run(step)
    else if ("deleteSceneRecord" in step) await deleteSceneRecord(step.deleteSceneRecord)
    else if ("expectSceneGapAtZero" in step) await expectSceneGapAtZero(step.expectSceneGapAtZero)
    else if ("cancelRun" in step) {
      const runId = runs[step.cancelRun]
      if (!runId) throw new SceneError("scene", "No run to stop", "Start a run before stopping it")
      must(await call(request, "POST", `${stack.asUrl}/_ref/runs/${encodeURIComponent(runId)}/cancel`, {}), "Stopping the run", "")
      runStatus[step.cancelRun] = await drive(keys[step.cancelRun], runId, { messages: [] })
    }
    else if ("catalog" in step) {
      if (worldSeams) await installCatalog(step.catalog)
      else await writeFile(join(stack.dataDir, "scene-catalog.json"), JSON.stringify(step.catalog))
    } else if ("dial" in step) {
      const [name, value] = parseDial(step.dial)
      const next = withDials(readDials(stack.worldDir), { [name]: value })
      if (DIAL_APPLIES[name] === "boot") {
        if (!stack.restart) throw new SceneError("scene", `Dial ${name} needs a server restart, which this stack cannot do`, "Set it with --dial when the world starts")
        await settleIndexing()
        await stack.restart(next)
      } else writeDials(stack.worldDir, next)
    }
    else if ("clock" in step) await setOffset(offset + parseOffset(step.clock))
    else if ("owner" in step) {
      const id = connections[step.on]
      if (!id) throw new SceneError("scene", `Unknown connection "${step.on}"`, "Add it with a connect step first")
      if (step.owner === "rename")
        must(await call(request, "PATCH", `${stack.asUrl}/_ref/connections/${id}`, { display_name: step.name }), "Renaming", "")
      else must(await call(request, "POST", `${stack.asUrl}/_ref/connections/${id}/${step.owner}`, {}), `Owner ${step.owner}`, "")
    } else if ("store" in step) {
      const handle = db()
      for (const sql of step.sql) {
        const bound = sql.replace(/\{conn:([\w-]+)\}/g, (_, as) => connections[as] ?? "").replace(/\{run:([\w-]+)\}/g, (_, as) => runs[as] ?? "")
        handle.exec(bound)
      }
      handle.close()
    }
  }
  // The world as it is looked at: the scene's live dials, over any `dial` steps.
  const now = readDials(stack.worldDir)
  writeDials(stack.worldDir, withDials(now, Object.fromEntries((["browser", "catalogue", "provider"] as const).filter(name => liveDialsAtEnd[name] !== "ok").map(name => [name, liveDialsAtEnd[name]]))))
  // Trace ids: of each connection's last run, and of each grant (the app's activity trace).
  const traces: Record<string, string> = {}
  for (const [as, runId] of Object.entries(runs)) {
    const row = db().prepare("SELECT trace_id FROM run_history WHERE run_id = ?").get(runId) as { trace_id?: string } | undefined
    if (row?.trace_id) traces[as] = row.trace_id
  }
  for (const [as, grantId] of Object.entries(grants)) {
    const row = db().prepare("SELECT trace_id FROM grants WHERE grant_id = ?").get(grantId) as { trace_id?: string } | undefined
    if (row?.trace_id) traces[as] = row.trace_id
  }
  async function approveRequest(as: string) {
    const requestUri = requests[as]
    if (!requestUri) throw new SceneError("scene", `Unknown app request "${as}"`, "Add a request step")
    const result = await approve(requestUri)
    return String(result.token)
  }
  async function personState(name: string) {
    const person = people[name]
    if (!person) throw new SceneError("scene", `Unknown person "${name}"`, "Name a person from an accept step in signedInAs")
    // A clock step can outlive the session; sign in again as the person would.
    await signIn(person.context, stack, person.signInName, person.password)
    return person.context.storageState()
  }
  async function closePeople() {
    for (const person of Object.values(people)) await person.context.close().catch(() => null)
  }
  return { adminSignInName, approvals, approveRequest, closePeople, invites, personState, readAsApp, connections, grants, pickerQueries, requests, runStatus, runs, sceneNow: () => Date.now() + offset, traces }
}

/** Let held runs finish so shutdown does not leave a connector waiting. */
export async function releaseHolds(stack: Stack) {
  const root = join(stack.dataDir, "scene-queue")
  if (!existsSync(root)) return
  for (const name of await readdir(root)) {
    if (existsSync(join(root, name, "held"))) await writeFile(join(root, name, "release"), "")
  }
}
