// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Fills an empty throwaway PostgreSQL database with made-up records in the
 * shape of `shape.ts`. PostgreSQL makes every value from the shipped
 * manifests' own schemas, so a page reads records it could really have been
 * given. The rows are the same on every run, apart from the dates, which end now.
 *
 *   node e2e/page-speed/fill.ts --database <url> [--records 1000000] [--runs 16500]
 *
 * The database must be empty and pass the repo's test-database rules
 * (`postgres-test-database-guard.ts`: port 55447, name
 * `pdpp_test_<name>_<8 hex>_<counter>`), so this can never write to a real one.
 * Differences from a
 * server that collected all this itself:
 * - the search index rows are absent (search is not one of the timed pages),
 *   and its bookkeeping says they are done, so no rebuild runs meanwhile;
 * - every record has one version, never updated or deleted.
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { registerConnector } from "../../reference-implementation/server/auth.ts"
import { closeDb, initDb } from "../../reference-implementation/server/db.ts"
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../../reference-implementation/server/postgres-storage.ts"
import { provisionTestDatabase } from "../../reference-implementation/server/postgres-test-database-guard.ts"
import { fingerprintSearchFields } from "../../reference-implementation/server/search-field-fingerprint.ts"
import { declaredRecordEventTimeField, semanticTimeForStorage } from "../../reference-implementation/server/semantic-time-coercion.ts"
import { CONNECTIONS, connectionId, type ConnectionShape, type StreamShape } from "./shape.ts"

interface Property { readonly type?: string | readonly string[]; readonly format?: string; readonly enum?: readonly unknown[] }
interface Stream {
  readonly name: string
  readonly primary_key: string | readonly string[]
  readonly cursor_field?: string
  readonly consent_time_field?: string
  readonly schema: { readonly properties: Record<string, Property>; readonly required?: readonly string[] }
  readonly relationships?: readonly { readonly stream: string; readonly foreign_key: string }[]
  readonly query?: { readonly search?: { readonly lexical_fields?: readonly string[] } }
}
interface Manifest { readonly connector_id: string; readonly streams: readonly Stream[] }

const MANIFESTS = join(import.meta.dirname, "../../reference-implementation/test/fixtures/shipped-manifests/connectors")
const OWNER = "owner_local"
const DAY = 86_400_000
const WORDS =
  "the of and to in we you that for it was on are with they at be this from have or by one had not but what all were when your can said there use each which she do how their if will up other about out many then them these so some her would make like him into time has look two more write go see number no way could people my than first water been call who oil its now find long down day did get come made may part train dinner invoice project meeting ticket garden recipe photo weekend holiday report update schedule budget music river window letter coffee signal harbor lantern market".split(" ")

const literal = (value: string): string => `'${value.replaceAll("'", "''")}'`
/** The same small whole number for the same row, field and run. */
const pick = (seed: number, below: number): string => `((hashint8extended(n, ${seed}) & 2147483647) % ${Math.max(1, Math.floor(below))})`

let seedCounter = 0
/** How many connections fill at the same time. */
const LANES = 3
/**
 * These keep counts while rows are added. The last one updates one row per source for every row added, which in one
 * large insert grows with the square of its size.
 * They are off during the fill; the server's own maintenance then counts everything, as it does after an upgrade.
 */
const BOOKKEEPING = [
  ["records", "pdpp_source_revision_records_insert"],
  ["records", "pdpp_record_live_counts_insert"],
  ["spine_events", "pdpp_source_revision_spine_events"],
] as const
const text = (length: number): string => {
  const seed = ++seedCounter
  return `substr(filler.body, 1 + ${pick(seed, 1500)}::int, ${Math.max(4, Math.round(length / 2))} + ${pick(seed + 1_000_000, Math.max(1, length))}::int)`
}

/** Later rows are later in time, and recent years hold more than early ones. */
const timeOf = (row: string, count: number, years: number, now: number): string =>
  `(${now}::float8 - ${years * 365 * DAY}::float8 * power(1 - (${row})::float8 / ${count + 1}, 1.6))`
const iso = (ms: string): string => `to_char(to_timestamp((${ms}) / 1000) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`

const typeOf = (property: Property): string => {
  const types = [property.type ?? "string"].flat()
  return types.find(type => type !== "null") ?? "null"
}

function dateValue(property: Property, name: string, ms: string): string {
  const type = typeOf(property)
  if (type === "integer" || type === "number") return `floor(${ms}${name.endsWith("_ms") ? "" : " / 1000"})::bigint`
  return property.format === "date" ? `substr(${iso(ms)}, 1, 10)` : iso(ms)
}

/** A parent for row `n`: a few parents hold most of the children, as long threads do. */
const parentRow = (parents: number, seed: number): string =>
  `(1 + floor(power(${pick(seed, 1_000_000)}::float8 / 1000000, 2.5) * ${parents}))::bigint`

function valueFor(name: string, property: Property, stream: Stream, shape: StreamShape, connection: ConnectionShape, counts: ReadonlyMap<string, number>, ms: string, now: number): string {
  const keys = [stream.primary_key].flat()
  const required = keys.includes(name) || (stream.schema.required ?? []).includes(name)
  const timeFields = [stream.cursor_field, stream.consent_time_field, declaredRecordEventTimeField(stream)]
  const orNull = (sql: string): string => (required ? sql : `CASE WHEN ${pick(++seedCounter, 7)} = 0 THEN NULL ELSE ${sql} END`)
  if (name === keys[0]) return shape.oneToOne ? `'messages-' || n` : `${literal(`${stream.name}-`)} || n`
  if (timeFields.includes(name)) return dateValue(property, name, ms)
  if (shape.oneToOne && name === "message_id") return `'messages-' || n`
  const parent = name === "thread_id" ? "threads" : stream.relationships?.find(relation => relation.foreign_key === name)?.stream
  if (parent && typeOf(property) === "string" && counts.has(parent)) return `${literal(`${parent}-`)} || ${parentRow(counts.get(parent) ?? 1, ++seedCounter)}`
  if (name === "thread_ts") {
    // One reply in three; the 40 busiest threads take most of them.
    return `CASE WHEN ${pick(++seedCounter, 3)} = 0 THEN ${iso(timeOf(parentRow(shape.count, ++seedCounter), shape.count, connection.years, now))} END`
  }
  if (property.enum) {
    const values = property.enum.filter(value => value !== null)
    return `(ARRAY[${values.map(value => literal(String(value))).join(",")}])[1 + ${pick(++seedCounter, values.length)}]`
  }
  const type = typeOf(property)
  if (type === "boolean") return `${pick(++seedCounter, 4)} = 0`
  if (type === "integer") return orNull(pick(++seedCounter, 500))
  if (type === "number") return orNull(`${pick(++seedCounter, 50_000)} / 100.0`)
  if (type === "array") return `'[]'::jsonb`
  if (type === "object") return `NULL`
  if (type !== "string") return "NULL"
  if (/^date(-time)?$/.test(property.format ?? "") || /(_at|_date|^date)$/.test(name)) return orNull(dateValue(property, name, ms))
  if (name === "role") return `(ARRAY['user','assistant'])[1 + n % 2]`
  if (/email/.test(name)) return `'person' || ${pick(++seedCounter, 3000)} || '@example.com'`
  if (/url|link|image|avatar|homepage/.test(name)) return orNull(`'https://example.com/' || ${pick(++seedCounter, 1_000_000)}`)
  if (/^(text|content|body|body_text|snippet|selftext|content_preview)$/.test(name)) return text(shape.text ?? 200)
  if (/description|summary|memo|note|instructions/.test(name)) return orNull(text(90))
  if (/title|name|subject|label/.test(name)) return text(34)
  return orNull(`${literal(`${name.slice(0, 6)}-`)} || ${pick(++seedCounter, 200)}`)
}

function recordSql(stream: Stream, shape: StreamShape, connection: ConnectionShape, counts: ReadonlyMap<string, number>, ms: string, now: number): string {
  const pairs = Object.entries(stream.schema.properties).map(([name, property]) =>
    `${literal(name)}, ${valueFor(name, property, stream, shape, connection, counts, ms, now)}`)
  // A function takes at most 100 arguments.
  const parts: string[] = []
  for (let index = 0; index < pairs.length; index += 40) parts.push(`jsonb_build_object(${pairs.slice(index, index + 40).join(", ")})`)
  return parts.join(" || ")
}

/** What a sync writes for each stored date, taken from the same rules the server uses. */
function semanticTimeSql(stream: Stream): string {
  const field = declaredRecordEventTimeField(stream) ?? stream.consent_time_field ?? stream.cursor_field
  if (!field) return "''"
  const type = typeOf(stream.schema.properties[field] ?? {})
  if (type === "string") return `coalesce(record_json->>${literal(field)}, '')`
  return iso(`(record_json->>${literal(field)})::float8 * ${field.endsWith("_ms") ? 1 : 1000}`)
}

async function fillConnection(connection: ConnectionShape, index: number, scale: number, now: number): Promise<number> {
  const manifest = JSON.parse(readFileSync(join(MANIFESTS, connection.connector, "manifest.json"), "utf8")) as Manifest
  const connectorId = await registerConnector(manifest as unknown as Parameters<typeof registerConnector>[0], { backfillRetrievalIndexes: false })
  const id = connectionId(index - 1)
  const connected = now - Math.min(connection.years, 1.5) * 365 * DAY
  await postgresQuery(
    `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind,
       source_binding_key, source_binding_json, created_at, updated_at, revoked_at)
     VALUES ($1, $2, $3, $4, 'active', $5, $1, '{}'::jsonb, $6, $6, NULL)`,
    [id, OWNER, connectorId, connection.name, connection.kind ?? "account", new Date(connected).toISOString()]
  )
  const shapes = connection.streams.map(shape => ({ ...shape, count: shape.count < 50 ? shape.count : Math.max(1, Math.round(shape.count * scale)) }))
  const counts = new Map(shapes.map(shape => [shape.stream, shape.count]))
  let total = 0
  for (const [streamIndex, shape] of shapes.entries()) {
    const stream = manifest.streams.find(candidate => candidate.name === shape.stream)
    if (!stream) throw new Error(`${connection.connector} has no stream ${shape.stream}`)
    // Connections fill at the same time, so each stream counts its fields from its own start.
    seedCounter = index * 100_000 + streamIndex * 1000
    const values = recordSql(stream, shape, connection, counts, timeOf("n", shape.count, connection.years, now), now)
    const ms = timeOf("n", shape.count, connection.years, now)
    const cursor = stream.cursor_field ? `record_json->>${literal(stream.cursor_field)}` : "NULL"
    // A second key field follows the first in the stored key, as the server writes it.
    const keys = [stream.primary_key].flat()
    const key = keys.length === 1
      ? `record_json->>${literal(keys[0])}`
      : `jsonb_build_array(${keys.map(name => `record_json->${literal(name)}`).join(", ")})::text`
    await postgresQuery(
      `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, first_copied_at,
         semantic_time, version, primary_key_text, cursor_value)
       SELECT $1, $2, $3, ${key}, record_json, copied, copied, ${semanticTimeSql(stream)}, n, ${key}, ${cursor}
         FROM (SELECT n, ${values} AS record_json,
                      ${iso(`greatest(${ms}, ${connected}::float8 + n)`)} AS copied
                 FROM generate_series(1, $4::bigint) AS series(n) CROSS JOIN made_up_filler AS filler) AS made`,
      [connectorId, id, shape.stream, shape.count]
    )
    await postgresQuery(
      `INSERT INTO record_changes(connector_id, connector_instance_id, stream, record_key, version, record_json, emitted_at)
       SELECT connector_id, connector_instance_id, stream, record_key, version, record_json, emitted_at
         FROM records WHERE connector_instance_id = $1 AND stream = $2`,
      [id, shape.stream]
    )
    await postgresQuery(
      "INSERT INTO version_counter(connector_id, connector_instance_id, stream, max_version) VALUES ($1, $2, $3, $4)",
      [connectorId, id, shape.stream, shape.count]
    )
    const fields = stream.query?.search?.lexical_fields ?? []
    if (fields.length > 0) {
      await postgresQuery(
        `INSERT INTO lexical_search_meta(connector_id, connector_instance_id, stream, fields_fingerprint, updated_at, indexed_through_version)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [connectorId, id, shape.stream, fingerprintSearchFields(fields), new Date(now).toISOString(), shape.count]
      )
    }
    await checkStoredDates(id, stream)
    total += shape.count
  }
  await fillRuns(connection, id, connectorId, connected, now)
  return total
}

/** The server's own rule, on real rows: made-up dates that sort wrongly would time the wrong reads. */
async function checkStoredDates(id: string, stream: Stream): Promise<void> {
  const { rows } = await postgresQuery(
    "SELECT record_json, semantic_time FROM records WHERE connector_instance_id = $1 AND stream = $2 ORDER BY version LIMIT 20",
    [id, stream.name]
  )
  for (const row of rows as { record_json: unknown; semantic_time: string }[]) {
    const expected = semanticTimeForStorage(row.record_json, {
      consentTimeField: stream.consent_time_field,
      cursorField: stream.cursor_field,
      eventTimeField: declaredRecordEventTimeField(stream),
    })
    if (row.semantic_time !== expected) throw new Error(`${id} ${stream.name}: stored date ${row.semantic_time}, the server would store ${expected}`)
  }
}

/** The syncs since the source was connected: each has a start, progress and an end, and one row in the run list. */
async function fillRuns(connection: ConnectionShape, id: string, connectorId: string, connected: number, now: number): Promise<void> {
  const step = (now - 1_800_000 - connected) / connection.runs
  const started = `(${connected}::float8 + run * ${step}::float8)`
  await postgresQuery(
    `INSERT INTO run_history(run_id, connector_instance_id, connector_id, trigger_kind, source_json, status, records_emitted,
       checkpoint_summary_json, trace_id, failure_reason, started_at, completed_at, facts_json, scheduler_managed, actor_type)
     SELECT 'run_' || $1 || '_' || run, $1, $2, 'scheduled', '{}'::jsonb, CASE WHEN run % 37 = 0 THEN 'failed' ELSE 'succeeded' END,
            run % 90, '{}'::jsonb, 'trc_' || $1 || '_' || run, CASE WHEN run % 37 = 0 THEN 'The service did not answer.' END,
            ${iso(started)}, ${iso(`${started} + 60000`)}, jsonb_build_object('records_emitted', run % 90, 'trigger_kind', 'scheduled'), true, 'runtime'
       FROM generate_series(1, $3::int) AS runs(run)`,
    [id, connectorId, connection.runs]
  )
  const last = connection.eventsPerRun
  await postgresQuery(
    `INSERT INTO spine_events(event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
       subject_type, subject_id, object_type, object_id, status, run_id, source_kind, source_id, connector_instance_id, data_json, version)
     SELECT 'evt_' || $1 || '_' || run || '_' || step,
            CASE WHEN step = 1 THEN 'run.started' WHEN step < ${last} THEN 'run.progress_reported'
                 WHEN run % 37 = 0 THEN 'run.failed' ELSE 'run.completed' END,
            ${iso(`${started} + step * 1000`)}, ${iso(`${started} + step * 1000`)}, 'scn_made_up', 'trc_' || $1 || '_' || run,
            'runtime', 'runtime', 'subject', $4, 'run', 'run_' || $1 || '_' || run,
            CASE WHEN step < ${last} THEN 'in_progress' WHEN run % 37 = 0 THEN 'failed' ELSE 'succeeded' END,
            'run_' || $1 || '_' || run, 'connector', $2, $1,
            CASE WHEN step = 1 THEN jsonb_build_object('connector_instance_id', $1, 'scope', jsonb_build_object('streams', $5::jsonb))
                 ELSE jsonb_build_object('connector_instance_id', $1, 'records_emitted', run % 90, 'message', 'Saved ' || step || ' groups') END, 'v1'
       FROM generate_series(1, $3::int) AS runs(run) CROSS JOIN generate_series(1, ${last}) AS steps(step)`,
    [id, connectorId, connection.runs, OWNER, JSON.stringify(connection.streams.map(({ stream }) => ({ name: stream })))]
  )
}

const { values } = parseArgs({ options: { database: { type: "string" }, records: { default: "1000000", type: "string" }, runs: { type: "string" } } })
if (!values.database) throw new Error("Give the throwaway database: --database postgresql://...")
const wanted = Number(values.records)
const shapeTotal = CONNECTIONS.flatMap(connection => connection.streams).reduce((sum, stream) => sum + stream.count, 0)
const shapeRuns = CONNECTIONS.reduce((sum, connection) => sum + connection.runs, 0)
/** How many times longer than in `shape.ts` each source's sync history is. */
const runScale = values.runs ? Number(values.runs) / shapeRuns : 1
const began = Date.now()

// Refuses a database that already holds records.
await provisionTestDatabase(values.database)
initDb(":memory:")
await initPostgresStorage({ backend: "postgres", databaseUrl: values.database } as Parameters<typeof initPostgresStorage>[0])
try {
  await postgresQuery("CREATE UNLOGGED TABLE made_up_filler(body text STORAGE PLAIN)")
  // About 3,500 characters of ordinary words; each text starts somewhere in the first 1,500.
  await postgresQuery(
    `INSERT INTO made_up_filler SELECT string_agg(($1::text[])[1 + (hashint8extended(n, 7) & 2147483647) % ${WORDS.length}], ' ' ORDER BY n) FROM generate_series(1, 750) AS words(n)`,
    [WORDS]
  )
  for (const [table, trigger] of BOOKKEEPING) await postgresQuery(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`)
  let total = 0
  const waiting = [...CONNECTIONS.entries()]
  const lane = async (): Promise<void> => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const [index, shape] = next
      const connection = { ...shape, runs: Math.max(1, Math.round(shape.runs * runScale)) }
      const added = await fillConnection(connection, index + 1, wanted / shapeTotal, began)
      total += added
      console.log(`${String(total).padStart(9)} records after ${Math.round((Date.now() - began) / 1000)} s: ${connection.connector}, ${connection.name}`)
    }
  }
  await Promise.all(Array.from({ length: LANES }, lane))
  for (const [table, trigger] of BOOKKEEPING) await postgresQuery(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`)
  await postgresQuery("DROP TABLE made_up_filler")
  // A server that has run for years has been vacuumed and analyzed; a fresh fill has not.
  await postgresQuery("VACUUM (ANALYZE)")
} finally {
  await closePostgresStorage()
  closeDb()
}
