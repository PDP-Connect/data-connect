// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A grant limited by time shows the same records whatever time zone the
 * database session runs in.
 *
 * Core, "Time constraint semantics": `record[field] >= since` and
 * `record[field] < until`, with `date` values compared by calendar order and no
 * time zone. Postgres used to cast a stored date text with `::timestamptz`,
 * which reads "2026-03-03" as midnight in the SESSION zone. East of UTC that
 * midnight is the evening of the day before in UTC, so the since day dropped
 * out and the until day came in: more of a person's records reached the app
 * than they approved. The same fixture is read on SQLite, on Postgres with the
 * session east of UTC, west of UTC and at UTC; every run must return the same
 * rows.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { appendGrantVisibilityClauses } from "../server/postgres-records.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord, queryRecords as queryRecordsUntyped } from "../server/records.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

interface Page {
  data: { id: string }[];
  meta?: { window?: { earliest_at: string | null; latest_at: string | null } };
}
type QueryRecordsFn = (
  storageTarget: unknown,
  stream: string,
  grant: unknown,
  requestParams: Record<string, unknown>,
  manifest: unknown
) => Promise<Page>;
const queryRecords = queryRecordsUntyped as QueryRecordsFn;

const CONNECTOR_ID = "session-zone-window";
const DATE_STREAM = "days";
const INSTANT_STREAM = "moments";
const ODD_STREAM = "odd";
const DAYS = ["2026-02-28", "2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04"];
// Each carries an explicit offset, so its instant is the same in every zone.
const MOMENTS: Record<string, string> = {
  m1: "2026-03-02T23:30:00-05:00", // 2026-03-03T04:30Z
  m2: "2026-03-03T00:30:00+09:00", // 2026-03-02T15:30Z
  m3: "2026-03-03T00:00:00Z",
  m4: "2026-03-03T23:59:59.999Z",
  m5: "2026-03-04T00:00:00Z",
};

// Values a person's source may hold that the two backends once read differently. Each is on a date-time field.
const ODD: Record<string, string> = {
  zoneless: "2026-03-03T10:00:00",
  subms: "2026-03-03T23:59:59.9999999Z",
  infinity: "infinity",
  negInfinity: "-infinity",
  noSuchDay: "2026-02-29",
  trailingSpace: "2026-03-03 ",
  leadingSpace: " 2026-03-03",
  words: "March 3, 2026",
  east14: "2026-03-03T10:00:00+14:00", // 2026-03-02T20:00Z
  east16: "2026-03-03T18:00:00+16:00", // 2026-03-03T02:00Z
  west23: "2026-03-02T10:00:00.25-23:59", // 2026-03-03T09:59Z
  east24: "2026-03-03T10:00:00+24:00", // no such offset
  noSeconds: "2026-03-03T10:00Z",
  offsetNoColon: "2026-03-03T10:00:00+0530", // 2026-03-03T04:30Z
  lowerCaseZ: "2026-03-03T10:00:00z",
  notADate: "n/a",
  spaceSeparator: "2026-03-03 10:00:00",
  hour24: "2026-03-03T24:00:00Z",
  second60: "2026-03-03T10:00:60Z",
  shortOffset: "2026-03-03T10:00:00+05", // 2026-03-03T05:00Z
  basicForm: "20260303",
  tabAndNewline: "\t2026-03-03\n",
};

const manifest = withFixtureSourceDeclaration(
  {
    capabilities: { human_interaction: [] },
    connector_id: CONNECTOR_ID,
    display_name: "Session zone test connector",
    manifest_uri: `https://sources.example/${CONNECTOR_ID}`,
    protocol_version: "0.1.0",
    streams: [
      {
        consent_time_field: "day",
        cursor_field: "day",
        name: DATE_STREAM,
        primary_key: ["id"],
        query: { range_filters: { day: ["gte", "lte"] } },
        schema: {
          properties: { day: { format: "date", type: "string" }, id: { type: "string" } },
          required: ["id", "day"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
      {
        consent_time_field: "at",
        cursor_field: "at",
        name: INSTANT_STREAM,
        primary_key: ["id"],
        query: { range_filters: { at: ["gte", "lte"] } },
        schema: {
          properties: { at: { format: "date-time", type: "string" }, id: { type: "string" } },
          required: ["id", "at"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
      {
        consent_time_field: "at",
        cursor_field: "at",
        name: ODD_STREAM,
        primary_key: ["id"],
        query: { range_filters: { at: ["gte", "lte"] } },
        schema: {
          properties: { at: { format: "date-time", type: "string" }, id: { type: "string" } },
          required: ["id", "at"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
    ],
    version: "1.0.0",
  },
  { sourceId: `https://sources.example/${CONNECTOR_ID}` }
);

const target = CONNECTOR_ID;

async function seed(): Promise<void> {
  await registerConnector(manifest);
  for (const day of DAYS) {
    // biome-ignore lint/performance/noAwaitInLoops: seeding keeps a fixed order.
    await ingestRecord(target, { data: { day, id: day }, emitted_at: `${day}T12:00:00.000Z`, key: day, stream: DATE_STREAM });
  }
  for (const [id, at] of Object.entries(MOMENTS)) {
    // biome-ignore lint/performance/noAwaitInLoops: seeding keeps a fixed order.
    await ingestRecord(target, { data: { at, id }, emitted_at: "2026-03-05T00:00:00.000Z", key: id, stream: INSTANT_STREAM });
  }
  await seedOdd();
}

async function seedOdd(): Promise<void> {
  for (const [id, at] of Object.entries(ODD)) {
    // biome-ignore lint/performance/noAwaitInLoops: seeding keeps a fixed order.
    await ingestRecord(target, { data: { at, id }, emitted_at: "2026-03-05T00:00:00.000Z", key: id, stream: ODD_STREAM });
  }
}

async function visible(stream: string, field: string, timeConstraint: Record<string, string | null>): Promise<string[]> {
  const grant = { streams: [{ fields: ["id", field], name: stream, time_constraint: { field, ...timeConstraint } }] };
  const response = await queryRecords(target, stream, grant, { order: "asc" }, manifest);
  return response.data.map((row) => row.id).sort();
}

async function refusal(stream: string, field: string, timeConstraint: Record<string, string | null>): Promise<string> {
  try {
    await visible(stream, field, timeConstraint);
    return "read";
  } catch (error) {
    return (error as { code?: string }).code ?? "error";
  }
}

/** Everything a grant can see, as one value, so each backend and zone is compared whole. */
async function readEverything(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  // Calendar days, boundary on both ends.
  out.dateSinceUntil = await visible(DATE_STREAM, "day", { since: "2026-03-01", until: "2026-03-03" });
  out.dateSinceOnly = await visible(DATE_STREAM, "day", { since: "2026-03-03" });
  out.dateUntilOnly = await visible(DATE_STREAM, "day", { until: "2026-03-01" });
  out.dateOneDay = await visible(DATE_STREAM, "day", { since: "2026-03-02", until: "2026-03-03" });
  // A stored grant that holds instants on a date field reads as before.
  out.dateLegacyInstants = await visible(DATE_STREAM, "day", {
    since: "2026-03-01T00:00:00Z",
    until: "2026-03-03T00:00:00Z",
  });
  // Instants with offsets: the exact instant decides.
  out.instantRange = await visible(INSTANT_STREAM, "at", {
    since: "2026-03-03T00:00:00Z",
    until: "2026-03-04T00:00:00Z",
  });
  // Values the backends once read differently.
  out.oddGrant = await visible(ODD_STREAM, "at", { since: "2026-03-03T00:00:00Z", until: "2026-03-04T00:00:00Z" });
  out.oddUntilOnly = await visible(ODD_STREAM, "at", { until: "2026-03-03T00:00:00Z" });
  // A bound that names no zone is UTC, whatever the zone of the server or of the database session.
  out.zonelessBound = await visible(ODD_STREAM, "at", { since: "2026-03-03T10:00:00", until: "2026-03-04T00:00:00" });
  // A bound the reader cannot read refuses the whole read; it is never "no bound".
  out.unreadableBounds = [
    await refusal(DATE_STREAM, "day", { since: "2026-02-29" }),
    await refusal(DATE_STREAM, "day", { until: "March 3, 2026" }),
    await refusal(ODD_STREAM, "at", { since: "2026-03-03T10:00:00Z", until: "infinity" }),
  ];
  // "No bound" is only an absent member. A stored null bound refuses the read on every backend.
  out.nullBounds = [
    await refusal(DATE_STREAM, "day", { since: null }),
    await refusal(ODD_STREAM, "at", { since: "2026-03-03T10:00:00Z", until: null }),
  ];
  // An offset bound on a date field is the instant it names.
  out.dateOffsetBound = await visible(DATE_STREAM, "day", { since: "2026-03-01T00:00:00+13:00" });
  const oddFiltered = await queryRecords(
    target,
    ODD_STREAM,
    { streams: [{ fields: ["id", "at"], name: ODD_STREAM }] },
    { filter: { at: { gte: "2026-03-03T00:00:00Z" } }, order: "asc" },
    manifest
  );
  out.oddRangeFilter = oddFiltered.data.map((row) => row.id).sort();
  // A filter's bound takes the field's own form (Core, "Owner range filters"): an instant on a date field is refused.
  out.dateOffsetRangeFilter = await queryRecords(
    target,
    DATE_STREAM,
    { streams: [{ fields: ["id", "day"], name: DATE_STREAM }] },
    { filter: { day: { lte: "2026-03-01T00:00:00+13:00" } }, order: "asc" },
    manifest
  ).then(
    () => "read",
    (error: { code?: string }) => error.code
  );
  // The window the person sees over a limited date field.
  const window = await queryRecords(
    target,
    DATE_STREAM,
    { streams: [{ fields: ["id", "day"], name: DATE_STREAM }] },
    { window: "exact" },
    manifest
  );
  out.window = window.meta?.window ?? null;
  // The owner's own range filter on a date field and on an instant field.
  const filtered = await queryRecords(
    target,
    DATE_STREAM,
    { streams: [{ fields: ["id", "day"], name: DATE_STREAM }] },
    { filter: { day: { gte: "2026-03-02", lte: "2026-03-03" } }, order: "asc" },
    manifest
  );
  out.dateRangeFilter = filtered.data.map((row) => row.id).sort();
  const instantFiltered = await queryRecords(
    target,
    INSTANT_STREAM,
    { streams: [{ fields: ["id", "at"], name: INSTANT_STREAM }] },
    { filter: { at: { gte: "2026-03-03T00:00:00Z", lte: "2026-03-03T23:59:59.999Z" } }, order: "asc" },
    manifest
  );
  out.instantRangeFilter = instantFiltered.data.map((row) => row.id).sort();
  return out;
}

const EXPECTED = {
  unreadableBounds: ["grant_invalid", "grant_invalid", "grant_invalid"],
  nullBounds: ["grant_invalid", "grant_invalid"],
  zonelessBound: ["lowerCaseZ", "subms"],
  dateOffsetBound: ["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04"],
  dateOffsetRangeFilter: "invalid_request",
  // Core 1510: only a valid date-time, with seconds and an offset with minutes, is inside a time limit.
  oddGrant: ["east16", "lowerCaseZ", "subms", "west23"],
  oddRangeFilter: ["east16", "leadingSpace", "lowerCaseZ", "noSeconds", "offsetNoColon", "shortOffset", "spaceSeparator", "subms", "tabAndNewline", "trailingSpace", "west23", "zoneless"],
  oddUntilOnly: ["east14"],
  dateLegacyInstants: ["2026-03-01", "2026-03-02"],
  dateOneDay: ["2026-03-02"],
  dateRangeFilter: ["2026-03-02", "2026-03-03"],
  dateSinceOnly: ["2026-03-03", "2026-03-04"],
  dateSinceUntil: ["2026-03-01", "2026-03-02"],
  dateUntilOnly: ["2026-02-28"],
  instantRange: ["m1", "m3", "m4"],
  instantRangeFilter: ["m1", "m3", "m4"],
  window: { earliest_at: "2026-02-28T00:00:00.000Z", latest_at: "2026-03-04T00:00:00.000Z" },
};

function pick(result: Record<string, unknown>): Record<string, unknown> {
  const { window, ...rest } = result;
  const w = window as { earliest_at: string; latest_at: string } | null;
  return { ...rest, window: w ? { earliest_at: w.earliest_at, latest_at: w.latest_at } : null };
}

test("SQLite: the grant reads the calendar days it names", async () => {
  initDb(":memory:");
  try {
    await seed();
    assert.deepEqual(pick(await readEverything()), EXPECTED);
  } finally {
    closeDb();
  }
});

test("SQLite: the server process's own time zone changes nothing", async () => {
  const saved = process.env.TZ;
  process.env.TZ = "Pacific/Kiritimati"; // UTC+14, the farthest east
  initDb(":memory:");
  try {
    await seed();
    assert.deepEqual(pick(await readEverything()), EXPECTED);
  } finally {
    closeDb();
    if (saved === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = saved;
    }
  }
});

const POSTGRES_URL = configuredPostgresTestUrl;

async function cleanupPostgres(): Promise<void> {
  for (const table of ["records", "record_changes", "version_counter", "retained_size_stream", "connectors"]) {
    const column = table === "retained_size_stream" ? "stream" : "connector_id";
    const value = table === "retained_size_stream" ? DATE_STREAM : CONNECTOR_ID;
    // biome-ignore lint/performance/noAwaitInLoops: ordered cleanup.
    await postgresQuery(`DELETE FROM ${table} WHERE ${column} = $1`, [value]).catch(() => undefined);
  }
}

if (POSTGRES_URL) {
  for (const zone of ["UTC", "Pacific/Kiritimati", "Pacific/Auckland", "Asia/Kolkata", "America/Los_Angeles", "Pacific/Pago_Pago"]) {
    test(`Postgres session in ${zone}: the same rows as SQLite`, async () => {
      initDb(":memory:");
      // libpq's PGOPTIONS reaches every connection the pool opens: the session
      // zone is the one the database reports, not one the test sets per query.
      const savedOptions = process.env.PGOPTIONS;
      process.env.PGOPTIONS = `-c timezone=${zone}`;
      // The server process sits at +14 too: a bound that names no zone must not be read in it.
      const savedTz = process.env.TZ;
      process.env.TZ = "Pacific/Kiritimati";
      await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
      try {
        await cleanupPostgres();
        const shown = await postgresQuery("SHOW timezone");
        assert.equal(shown.rows[0]?.TimeZone ?? shown.rows[0]?.timezone, zone, "the session really runs in this zone");
        await seed();
        assert.deepEqual(pick(await readEverything()), EXPECTED);
      } finally {
        await cleanupPostgres();
        await closePostgresStorage();
        closeDb();
        if (savedTz === undefined) {
          delete process.env.TZ;
        } else {
          process.env.TZ = savedTz;
        }
        if (savedOptions === undefined) {
          process.env.PGOPTIONS = undefined;
          delete process.env.PGOPTIONS;
        } else {
          process.env.PGOPTIONS = savedOptions;
        }
      }
    });
  }
} else {
  // biome-ignore lint/suspicious/noEmptyBlockStatements: intentional skip when no Postgres is configured.
  test("Postgres: session-zone parity (skipped: PDPP_TEST_POSTGRES_URL unset)", { skip: true }, () => {});
}

test("PostgreSQL clause builder: a null bound refuses, and only an absent member means no bound", () => {
  const build = (timeConstraint: Record<string, unknown>) =>
    appendGrantVisibilityClauses([], [], { timeConstraint } as unknown as Parameters<typeof appendGrantVisibilityClauses>[2]);
  for (const bound of [{ since: null }, { until: null }]) {
    assert.throws(() => build({ field: "at", ...bound }), { code: "grant_invalid" });
  }
  build({ field: "at", since: "2026-03-03T10:00:00Z" });
});
