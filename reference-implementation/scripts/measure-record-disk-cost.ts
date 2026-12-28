// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What one record costs on disk in PostgreSQL, table by table and index by index.
 *
 * Writes invented messages (about 400 bytes of JSON) through the server's own device write path
 * (`ingestDeviceRecords`, then `maintainDeviceRecordIndexes`), then a second version of each that only adds two
 * fields, and prints bytes per record after each of the two passes. Run the same command before and after a change.
 *
 *   node scripts/provision-test-database.ts postgresql://postgres@127.0.0.1:55447/<empty scratch database>
 *   PDPP_TEST_POSTGRES_URL=<the same address> node --import tsx scripts/measure-record-disk-cost.ts \
 *     --records 1000000 --workers 4 --json out.json
 *
 *   --records N   messages (default 100000)
 *   --workers N   processes that write at once, each its own connection (default 1; use 1 to compare times)
 *   --vectors N   also write an invented vector of N numbers for each text (0, the default: none). The vectors carry
 *                 no meaning: they show size, never how well a search finds things
 *   --no-words    leave the word search out
 *
 * It refuses any database that is not a provisioned, empty scratch database.
 */

import { type ChildProcess, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { on, once } from "node:events";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { postgresEmitSpineEvent } from "../lib/postgres-spine.ts";
import { registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import {
  closePostgresStorage,
  initPostgresStorage,
  postgresQuery,
  runPostgresRunHistoryIndexMaintenance,
} from "../server/postgres-storage.ts";
import { assertTestDatabaseMarker, createAlreadyAdmittedTestDatabaseChildAttachment } from "../server/postgres-test-database-guard.ts";
import { ingestDeviceRecords, maintainDeviceRecordIndexes } from "../server/records.ts";
import { configureSemanticBackend, makeStubBackend } from "../server/search-semantic.ts";
import { withFixtureSourceDeclaration } from "../test/helpers/fixture-source-declaration.ts";
import { configuredPostgresTestUrl } from "../test/helpers/postgres-test-urls.ts";

const CONNECTOR_ID = "disk-cost-fixture";
const OWNER = "owner_disk_cost";
const DEVICE_ID = "device_disk_cost";
const STREAM = "messages";
const FINGERPRINT = "disk-cost";
const BATCH = 500;
const RECORDS_PER_EVENT = 50;
const START = Date.UTC(2025, 0, 1);

const { values: args } = parseArgs({
  options: {
    json: { type: "string" },
    "no-words": { default: false, type: "boolean" },
    records: { default: "100000", type: "string" },
    vectors: { default: "0", type: "string" },
    worker: { type: "string" },
    workers: { default: "1", type: "string" },
  },
});
const total = Number(args.records);
const workers = Number(args.workers);
const vectors = Number(args.vectors);
const LABELS = {
  role: ["user", "assistant", "tool"],
  type: ["message", "summary", "tool_use", "tool_result", "system"],
  user_type: ["external", "internal"],
} as const;
const SEARCHED = ["text", "role", "type", "user_type"];

/** A list of invented words; a few are common and most are rare, as in real text. */
const WORDS = Array.from({ length: 20_000 }, (_, index) => {
  const digest = createHash("sha256").update(`word ${index}`).digest();
  const letters = "etaoinshrdlucmfwypvbgkjqxz";
  return Array.from({ length: 3 + (index % 7) }, (_unused, place) => letters[(digest[place] as number) % 26]).join("");
});

function random(seed: number): () => number {
  let state = (seed * 2_654_435_761) >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 4_294_967_296;
  };
}

function message(index: number, version: 1 | 2) {
  const next = random(index + 1);
  const words = Array.from({ length: 28 + Math.floor(next() * 20) }, () => WORDS[Math.floor(next() ** 4 * WORDS.length)]);
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)] as T;
  const id = createHash("md5").update(`message ${index}`).digest("hex");
  const data = {
    id,
    role: pick(LABELS.role),
    text: words.join(" "),
    type: pick(LABELS.type),
    user_type: pick(LABELS.user_type),
    ...(version === 2 ? { folder: `project-${index % 40}`, position: index } : {}),
  };
  // The second copy is read later, as in a real sync.
  const emittedAt = new Date(START + index * 1000 + (version === 2 ? 86_400_000 * 30 : 0)).toISOString();
  return { data, emitted_at: emittedAt, key: id, op: "upsert" as const, stream: STREAM };
}

const instanceOf = (worker: number) => `cin_disk_cost_${worker}`;

async function setUp(): Promise<void> {
  const properties = Object.fromEntries(
    [...SEARCHED, "id", "folder"].map((name) => [name, { type: "string" }] as const)
  );
  await registerConnector(
    withFixtureSourceDeclaration({
      capabilities: { human_interaction: [] },
      connector_id: CONNECTOR_ID,
      display_name: CONNECTOR_ID,
      manifest_uri: `https://sources.example/${CONNECTOR_ID}`,
      protocol_version: "0.1.0",
      streams: [
        {
          name: STREAM,
          primary_key: ["id"],
          query: {
            search: {
              ...(args["no-words"] ? {} : { lexical_fields: SEARCHED }),
              ...(vectors > 0 ? { semantic_fields: ["text"] } : {}),
            },
          },
          schema: {
            properties: { ...properties, position: { type: "integer" } },
            required: ["id"],
            type: "object",
          },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
      ],
      version: "0.1.0",
    })
  );
  const now = new Date(START).toISOString();
  await postgresQuery(
    "INSERT INTO device_exporters (device_id, owner_subject_id, display_name, created_at, updated_at) VALUES ($1, $2, $1, $3, $3)",
    [DEVICE_ID, OWNER, now]
  );
  for (let worker = 0; worker < workers; worker += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: a handful of set-up rows.
    await postgresQuery(
      `INSERT INTO connector_instances
         (connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
       VALUES ($1, $2, $3, $1, 'local_device', $1, $4, $4)`,
      [instanceOf(worker), OWNER, CONNECTOR_ID, now]
    );
  }
}

/** One process's share of one pass. Returns the seconds spent saving and the seconds spent on search. */
async function writeShare(worker: number, version: 1 | 2): Promise<{ save: number; search: number }> {
  const connectorInstanceId = instanceOf(worker);
  const target = { connector_id: CONNECTOR_ID, connector_instance_id: connectorInstanceId };
  const share = Math.floor(total / workers) + (worker < total % workers ? 1 : 0);
  const batchId = `batch_${worker}_${version}`;
  const reservation = {
    batchId,
    batchSeq: version,
    bodyHash: batchId,
    connectorId: CONNECTOR_ID,
    connectorInstanceId,
    deviceId: DEVICE_ID,
    manifestFingerprint: FINGERPRINT,
    sourceInstanceId: connectorInstanceId,
  };
  await postgresQuery(
    `INSERT INTO device_ingest_batch_outcomes
       (device_id, batch_id, body_hash, source_instance_id, connector_instance_id, connector_id, batch_seq, status, record_count, manifest_fingerprint, created_at)
     VALUES ($1, $2, $2, $3, $3, $4, $5, 'processing', $6, $7, $8)`,
    [DEVICE_ID, batchId, connectorInstanceId, CONNECTOR_ID, version, share, FINGERPRINT, new Date().toISOString()]
  );
  const attemptContext = {
    manifestFingerprint: FINGERPRINT,
    semanticCapabilityIdentity: "",
    streams: {
      [STREAM]: {
        appendOnly: false,
        consentTimeField: null,
        cursorField: null,
        lexicalFields: args["no-words"] ? [] : SEARCHED,
        primaryKey: ["id"],
        semanticFields: vectors > 0 ? ["text"] : [],
      },
    },
  };
  let save = 0;
  let search = 0;
  for (let start = 0; start < share; start += BATCH) {
    const records = Array.from({ length: Math.min(BATCH, share - start) }, (_, offset) =>
      message((start + offset) * workers + worker, version)
    );
    const versions: number[] = [];
    const saveStarted = performance.now();
    while (versions.length < records.length) {
      // biome-ignore lint/performance/noAwaitInLoops: the server saves a device's groups one after the other.
      const outcomes = await ingestDeviceRecords(target, records.slice(versions.length), {
        attemptContext,
        deferIndexes: true,
        deviceReservation: { ...reservation, inputIndex: start + versions.length, savedInputIndexes: new Set() },
        requireConnectionAdmission: true,
      } as unknown as Parameters<typeof ingestDeviceRecords>[2]);
      versions.push(...outcomes.map((outcome) => Number(outcome.version)));
    }
    const searchStarted = performance.now();
    save += searchStarted - saveStarted;
    if (!args["no-words"] || vectors > 0) {
      await maintainDeviceRecordIndexes(
        target,
        records.map((record, index) => ({ inputIndex: start + index, record, version: versions[index] as number })),
        { attemptContext, concurrency: 4 } as unknown as Parameters<typeof maintainDeviceRecordIndexes>[2]
      );
      search += performance.now() - searchStarted;
    }
    const at = new Date(START + start * 1000).toISOString();
    for (let index = 0; index < Math.ceil(records.length / RECORDS_PER_EVENT); index += 1) {
      const runId = `run_${worker}_${version}_${start}_${index >> 1}`;
      await postgresEmitSpineEvent({
        actor_id: CONNECTOR_ID,
        actor_type: "runtime",
        connector_instance_id: connectorInstanceId,
        data: { records: RECORDS_PER_EVENT, source: { id: CONNECTOR_ID, kind: "connector" } },
        event_type: index % 2 === 0 ? "run.started" : "run.completed",
        object_id: runId,
        object_type: "run",
        occurred_at: at,
        run_id: runId,
        source_id: CONNECTOR_ID,
        source_kind: "connector",
        status: index % 2 === 0 ? "started" : "succeeded",
        trace_id: `trace_${runId}`,
      } as Parameters<typeof postgresEmitSpineEvent>[0]);
    }
  }
  return { save: save / 1000, search: search / 1000 };
}

const TABLES = ["records", "record_changes", "lexical_search_index", "semantic_search_blob", "spine_events"];

/** Bytes of each table (with its long-value store) and each of its indexes. `rows` divides them. */
async function sizes() {
  for (const table of TABLES) {
    // biome-ignore lint/performance/noAwaitInLoops: one table at a time.
    await postgresQuery(`VACUUM (ANALYZE) ${table}`);
    // A GIN index keeps new entries in a pending list; the vacuum above has moved them into place.
  }
  const { rows } = await postgresQuery<{ bytes: string; name: string; table: string }>(
    `SELECT c.relname AS "table", '(table)' AS name, pg_table_size(c.oid)::text AS bytes
       FROM pg_class c WHERE c.oid = ANY(SELECT to_regclass(t) FROM unnest($1::text[]) AS t)
     UNION ALL
     SELECT c.relname, i.relname, pg_relation_size(i.oid)::text
       FROM pg_index x JOIN pg_class c ON c.oid = x.indrelid JOIN pg_class i ON i.oid = x.indexrelid
      WHERE c.oid = ANY(SELECT to_regclass(t) FROM unnest($1::text[]) AS t)`,
    [TABLES]
  );
  const { rows: counts } = await postgresQuery<{ json: string; text: string }>(
    `SELECT avg(octet_length(record_json::text))::numeric(10,1)::text AS json,
            avg(octet_length(record_json->>'text'))::numeric(10,1)::text AS text FROM records`
  );
  const { rows: events } = await postgresQuery<{ n: string }>("SELECT count(*)::text AS n FROM spine_events");
  return { events: Number(events[0]?.n), json: counts[0], rows: rows.map((row) => ({ ...row, bytes: Number(row.bytes) })) };
}

type Share = Awaited<ReturnType<typeof writeShare>>;

/** Starts the writers while the database is still empty: only then may the guard admit them. */
async function startWriters(): Promise<(version: 1 | 2) => Promise<Share[]>> {
  if (workers === 1) return async (version) => [await writeShare(0, version)];
  const children: ChildProcess[] = [];
  while (children.length < workers) {
    // biome-ignore lint/performance/noAwaitInLoops: the first call creates the table that the others use.
    const attachment = await createAlreadyAdmittedTestDatabaseChildAttachment(configuredPostgresTestUrl as string);
    const child = fork(fileURLToPath(import.meta.url), [...process.argv.slice(2), "--worker", String(children.length)], {
      env: { ...process.env, MEASURE_ATTACHMENT: attachment },
    });
    const [code] = await Promise.race([once(child, "message"), once(child, "exit")]);
    if (code !== "ready") throw new Error(`a writer stopped with code ${code}`);
    children.push(child);
  }
  return (version) =>
    Promise.all(
      children.map(async (child) => {
        const answer = Promise.race([once(child, "message"), once(child, "exit")]);
        child.send(version);
        const [share] = await answer;
        if (typeof share !== "object" || share === null) throw new Error(`a writer stopped with code ${share}`);
        return share as Share;
      })
    );
}

function print(title: string, measured: Awaited<ReturnType<typeof sizes>>) {
  console.log(`\n${title}: bytes per record (events: bytes per event). JSON ${measured.json?.json}, its text ${measured.json?.text}`);
  for (const table of TABLES) {
    const divisor = table === "spine_events" ? measured.events : total;
    const own = measured.rows.filter((row) => row.table === table).sort((a, b) => (a.name === "(table)" ? -1 : b.name === "(table)" ? 1 : b.bytes - a.bytes));
    const sum = own.reduce((value, row) => value + row.bytes, 0);
    console.log(`${table.padEnd(46)} ${(sum / divisor).toFixed(1).padStart(9)}`);
    for (const row of own) console.log(`  ${row.name.padEnd(44)} ${(row.bytes / divisor).toFixed(1).padStart(9)}`);
  }
}

if (!configuredPostgresTestUrl) {
  throw new Error("Set PDPP_TEST_POSTGRES_URL to a provisioned, empty scratch database.");
}
initDb(":memory:");
configureSemanticBackend(vectors > 0 ? makeStubBackend({ dimensions: vectors }) : null);
if (args.worker) {
  // The parent proved that the database was empty; it holds this command's own records later.
  await initPostgresStorage(
    { backend: "postgres", databaseUrl: configuredPostgresTestUrl },
    { testOnlyAlreadyAdmittedChildAttachment: process.env.MEASURE_ATTACHMENT ?? "" }
  );
  const orders = on(process, "message");
  process.send?.("ready");
  for await (const [version] of orders) {
    process.send?.(await writeShare(Number(args.worker), version as 1 | 2));
    if (version === 2) break;
  }
} else {
  await assertTestDatabaseMarker(configuredPostgresTestUrl);
  await initPostgresStorage({ backend: "postgres", databaseUrl: configuredPostgresTestUrl });
  await runPostgresRunHistoryIndexMaintenance();
  await setUp();
  const write = await startWriters();
  const report: Record<string, unknown> = { records: total, vectors, workers };
  for (const version of [1, 2] as const) {
    // biome-ignore lint/performance/noAwaitInLoops: the second pass changes what the first wrote.
    const started = performance.now();
    const parts = await write(version);
    const time = { parts, seconds: (performance.now() - started) / 1000 };
    const measured = await sizes();
    report[`pass${version}`] = { ...measured, time };
    print(version === 1 ? "First version of each record" : "After a second version that only adds two fields", measured);
    console.log(`time ${time.seconds.toFixed(1)} s; saving ${time.parts.map((part) => part.save.toFixed(1)).join(" ")}; search ${time.parts.map((part) => part.search.toFixed(1)).join(" ")}`);
  }
  if (args.json) writeFileSync(args.json, JSON.stringify(report, null, 1));
}
await closePostgresStorage();
closeDb();
process.exit(0);
