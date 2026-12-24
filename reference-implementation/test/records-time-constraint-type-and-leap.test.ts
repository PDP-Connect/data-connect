// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A grant limited by time compares values by its frozen type and orders a leap second where Core puts it.
 *
 * Core, "Time constraint semantics" (conformance line 22): the server "compares time values and bounds by the grant's
 * frozen `time_constraint.type`", "validates values itself under RFC 3339, including its leap-second rule", and
 * "excludes a record whose value is absent, null, or invalid from every read surface". A `:60` second is valid only
 * as 23:59:60 UTC on a day the IERS table inserted a leap second; it orders after `:59.999` of that minute and before
 * the next minute (RFC 3339 Section 5.7).
 *
 * Every case is read by the in-process check, by the SQLite list and single read, and by the Postgres list and single
 * read; all must give the same verdict.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { passesTimeConstraint } from "../server/record-filters.ts";
import { getRecord as getRecordUntyped, ingestRecord, queryRecords as queryRecordsUntyped } from "../server/records.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

type Anything = (...args: unknown[]) => Promise<unknown>;
const queryRecords = queryRecordsUntyped as unknown as (...args: unknown[]) => Promise<{ data: { id: string }[] }>;
const getRecord = getRecordUntyped as unknown as Anything;

const CONNECTOR_ID = "time-type-and-leap";
const DAYS = "days";
const MOMENTS = "moments";
const WEIRD = "weird";
const FINE = "fine";
// A field name with a quote, a backslash and a double quote must stay inside its literal on every path.
const WEIRD_FIELD = `o'k\\x"y`;

// The measured case: a date-time inside a date field.
const DAY_VALUES: Record<string, string> = {
  d1: "2026-03-01",
  d2: "2026-03-02",
  d3: "2026-03-03",
  d4: "2026-03-01T00:00:00Z",
  year0: "0000-06-01", // no year 0 in the Gregorian calendar the readers share
};

const MOMENT_VALUES: Record<string, string> = {
  m1: "2016-12-31T23:59:60Z", // a valid leap second
  leapOffset: "2017-01-01T08:59:60+09:00", // 2016-12-31T23:59:60Z
  leapLower: "2016-12-31t23:59:60z",
  leapFraction: "2016-12-31T23:59:60.5Z",
  leapNegZero: "2016-12-31T23:59:60-00:00",
  leapWrongMinute: "2016-12-31T23:58:60Z",
  leapWrongHour: "2016-12-31T12:59:60Z",
  leapWrongDay: "2016-12-30T23:59:60Z", // no leap second that day
  leapWrongOffset: "2016-12-31T23:59:60+09:00", // 14:59:60Z
  lastOfMinute: "2016-12-31T23:59:59.999Z",
  nextMinute: "2017-01-01T00:00:00Z",
  earlier: "2016-12-31T12:00:00Z",
  dateOnly: "2016-12-31", // a date in a date-time field
  year0: "0000-06-01T00:00:00Z",
  subMs: "2016-12-31T12:00:00.0005Z",
  leapSub: "2016-12-31T23:59:60.0005Z",
};

// Instants less than a millisecond apart, and one written with more digits and an offset.
const FINE_VALUES: Record<string, string> = {
  before: "2026-01-01T00:00:00.123456788Z",
  atSince: "2026-01-01T00:00:00.123456789Z",
  atSinceLonger: "2026-01-01T09:00:00.123456789000+09:00",
  inside: "2026-01-01T00:00:00.12345678900000000001Z",
  atUntil: "2026-01-01T00:00:00.123456791Z",
  wholeMs: "2026-01-01T00:00:00.123Z",
};

const WEIRD_VALUES: Record<string, string> = {
  w1: "2016-12-31T12:00:00Z",
  w2: "2017-01-01T12:00:00Z",
};

const manifestStream = (name: string, field: string, format: string) => ({
  consent_time_field: field,
  cursor_field: field,
  name,
  primary_key: ["id"],
  query: { range_filters: { [field]: ["gte", "lte"] } },
  schema: {
    properties: { [field]: { format, type: "string" }, id: { type: "string" } },
    required: ["id", field],
    type: "object",
  },
  selection: { fields: true, resources: true },
  semantics: "mutable_state",
});

const manifest = withFixtureSourceDeclaration(
  {
    capabilities: { human_interaction: [] },
    connector_id: CONNECTOR_ID,
    display_name: "Time type and leap test connector",
    manifest_uri: `https://sources.example/${CONNECTOR_ID}`,
    protocol_version: "0.1.0",
    streams: [
      manifestStream(DAYS, "day", "date"),
      manifestStream(MOMENTS, "at", "date-time"),
      manifestStream(WEIRD, WEIRD_FIELD, "date-time"),
      manifestStream(FINE, "at", "date-time"),
    ],
    version: "1.0.0",
  },
  { sourceId: `https://sources.example/${CONNECTOR_ID}` }
);

async function seed(): Promise<void> {
  await registerConnector(manifest);
  for (const [stream, field, values] of [
    [DAYS, "day", DAY_VALUES],
    [MOMENTS, "at", MOMENT_VALUES],
    [WEIRD, WEIRD_FIELD, WEIRD_VALUES],
    [FINE, "at", FINE_VALUES],
  ] as const) {
    for (const [id, value] of Object.entries(values)) {
      // biome-ignore lint/performance/noAwaitInLoops: seeding keeps a fixed order.
      await ingestRecord(CONNECTOR_ID, {
        data: { [field]: value, id },
        emitted_at: "2026-03-05T00:00:00.000Z",
        key: id,
        stream,
      });
    }
  }
}

interface Scenario {
  expected: string[];
  name: string;
  stream: string;
  timeConstraint: Record<string, string>;
}

const FIELD: Record<string, string> = { [DAYS]: "day", [MOMENTS]: "at", [FINE]: "at", [WEIRD]: WEIRD_FIELD };
const VALUES: Record<string, Record<string, string>> = {
  [DAYS]: DAY_VALUES,
  [MOMENTS]: MOMENT_VALUES,
  [FINE]: FINE_VALUES, [WEIRD]: WEIRD_VALUES,
};

const SCENARIOS: Scenario[] = [
  {
    // Measured exchange 1: only d1 and d2 are in the limit; d4 is a date-time in a date field, so it is invalid.
    expected: ["d1", "d2"],
    name: "a date-time stored in a date field is withheld",
    stream: DAYS,
    timeConstraint: { since: "2026-03-01", type: "date", until: "2026-03-03" },
  },
  {
    // Measured exchange 2: the leap second is inside [2016-12-31, 2017-01-01).
    expected: ["leapFraction", "leapLower", "leapNegZero", "leapOffset", "lastOfMinute", "m1", "earlier", "subMs", "leapSub"].sort(),
    name: "a valid leap second is inside an until that is the next midnight",
    stream: MOMENTS,
    timeConstraint: { since: "2016-12-31T00:00:00Z", type: "date-time", until: "2017-01-01T00:00:00Z" },
  },
  {
    expected: ["nextMinute"],
    name: "a since at the next midnight excludes the leap second",
    stream: MOMENTS,
    timeConstraint: { since: "2017-01-01T00:00:00Z", type: "date-time" },
  },
  {
    // A bound may itself be a leap second: it orders after :59.999 and keeps every leap second at or after it.
    expected: ["leapFraction", "leapLower", "leapNegZero", "leapOffset", "leapSub", "m1", "nextMinute"].sort(),
    name: "a since that is the leap second keeps it and everything after it",
    stream: MOMENTS,
    timeConstraint: { since: "2016-12-31T23:59:60Z", type: "date-time" },
  },
  {
    expected: ["lastOfMinute", "earlier", "subMs"].sort(),
    name: "an until that is the leap second excludes it",
    stream: MOMENTS,
    timeConstraint: { type: "date-time", until: "2016-12-31T23:59:60Z" },
  },
  {
    expected: ["leapFraction"],
    name: "a since inside the leap second orders by its fraction",
    stream: MOMENTS,
    timeConstraint: { since: "2016-12-31T23:59:60.25Z", type: "date-time", until: "2017-01-01T00:00:00Z" },
  },
  {
    // Year 0000 is no valid year; an until-only grant must not disclose it.
    expected: ["d1", "d2"],
    name: "year 0000 is withheld under an until-only date grant",
    stream: DAYS,
    timeConstraint: { type: "date", until: "2026-03-03" },
  },
  {
    expected: ["leapFraction", "leapLower", "leapNegZero", "leapOffset", "lastOfMinute", "m1", "earlier", "subMs", "leapSub"].sort(),
    name: "year 0000 is withheld under an until-only date-time grant",
    stream: MOMENTS,
    timeConstraint: { type: "date-time", until: "2017-01-01T00:00:00Z" },
  },
  // Core compares fractional seconds exactly, at any length, and never rounds.
  {
    expected: ["leapFraction", "leapLower", "leapNegZero", "leapOffset", "lastOfMinute", "leapSub", "m1"].sort(),
    name: "a since finer than a millisecond leaves out what is before it in the same millisecond",
    stream: MOMENTS,
    timeConstraint: { since: "2016-12-31T12:00:00.0009Z", type: "date-time", until: "2017-01-01T00:00:00Z" },
  },
  {
    expected: ["leapFraction", "leapSub"],
    name: "a since finer than a millisecond is exact inside a leap second",
    stream: MOMENTS,
    timeConstraint: { since: "2016-12-31T23:59:60.0005Z", type: "date-time", until: "2017-01-01T00:00:00Z" },
  },
  {
    expected: ["earlier", "lastOfMinute", "leapLower", "leapNegZero", "leapOffset", "m1", "subMs"].sort(),
    name: "an until finer than a millisecond keeps what is before it in the same millisecond",
    stream: MOMENTS,
    timeConstraint: { since: "2016-12-31T12:00:00.000Z", type: "date-time", until: "2016-12-31T23:59:60.0005Z" },
  },
  {
    expected: ["atSince", "atSinceLonger", "inside"],
    name: "a window of two nanoseconds holds its start and not its end, whatever the offsets",
    stream: FINE,
    timeConstraint: { since: "2026-01-01T01:00:00.123456789+01:00", type: "date-time", until: "2025-12-31T19:00:00.123456791-05:00" },
  },
  {
    expected: ["atSince", "atSinceLonger", "atUntil", "before", "inside", "wholeMs"],
    name: "a since on a whole millisecond keeps every finer value after it",
    stream: FINE,
    timeConstraint: { since: "2026-01-01T00:00:00.123Z", type: "date-time" },
  },
  {
    expected: ["w1"],
    name: "a field name with a quote and a backslash stays inside its literal",
    stream: WEIRD,
    timeConstraint: { since: "2016-12-31T00:00:00Z", type: "date-time", until: "2017-01-01T00:00:00Z" },
  },
];

function inProcess(scenario: Scenario): string[] {
  const field = FIELD[scenario.stream] ?? "";
  return Object.entries(VALUES[scenario.stream] ?? {})
    .filter(([, value]) => passesTimeConstraint({ [field]: value }, { field, ...scenario.timeConstraint }))
    .map(([id]) => id)
    .sort();
}

async function listed(scenario: Scenario): Promise<string[]> {
  const field = FIELD[scenario.stream] ?? "";
  const grant = {
    streams: [{ fields: ["id", field], name: scenario.stream, time_constraint: { field, ...scenario.timeConstraint } }],
  };
  const page = await queryRecords(CONNECTOR_ID, scenario.stream, grant, { limit: 100, order: "asc" }, manifest);
  return page.data.map((row) => row.id).sort();
}

async function singleReads(scenario: Scenario): Promise<string[]> {
  const field = FIELD[scenario.stream] ?? "";
  const grant = {
    streams: [{ fields: ["id", field], name: scenario.stream, time_constraint: { field, ...scenario.timeConstraint } }],
  };
  const visible: string[] = [];
  for (const id of Object.keys(VALUES[scenario.stream] ?? {})) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: one read at a time.
      await getRecord(CONNECTOR_ID, scenario.stream, id, grant, manifest, {});
      visible.push(id);
    } catch {
      // A withheld record answers not found.
    }
  }
  return visible.sort();
}

async function everyPath(scenario: Scenario): Promise<Record<string, string[]>> {
  return { inProcess: inProcess(scenario), list: await listed(scenario), single: await singleReads(scenario) };
}

function check(scenario: Scenario, got: Record<string, string[]>): void {
  const expected = [...scenario.expected].sort();
  for (const [path, ids] of Object.entries(got)) {
    assert.deepEqual(ids, expected, `${scenario.name}: ${path}`);
  }
}

// A `type` that is present but not `date` or `date-time` makes the constraint unreadable: nothing is disclosed.
async function assertUnknownTypeRefused(): Promise<void> {
  for (const type of ["datetime", "", "DATE"]) {
    const grant = { streams: [{ fields: ["id", "at"], name: MOMENTS, time_constraint: { field: "at", since: "2016-12-31T00:00:00Z", type } }] };
    // biome-ignore lint/performance/noAwaitInLoops: one grant at a time.
    await assert.rejects(queryRecords(CONNECTOR_ID, MOMENTS, grant, { limit: 100 }, manifest), { code: "grant_invalid" }, `list, type ${type}`);
    await assert.rejects(getRecord(CONNECTOR_ID, MOMENTS, "m1", grant, manifest, {}), { code: "grant_invalid" }, `single, type ${type}`);
    assert.throws(() => passesTimeConstraint({ at: "2016-12-31T23:59:60Z" }, { field: "at", since: "2016-12-31T00:00:00Z", type }), { code: "grant_invalid" });
  }
}

test("in process: type and leap-second rules", () => {
  for (const scenario of SCENARIOS) {
    assert.deepEqual(inProcess(scenario), [...scenario.expected].sort(), scenario.name);
  }
});

test("SQLite: the list and the single read give the in-process verdicts", async () => {
  initDb(":memory:");
  try {
    await seed();
    for (const scenario of SCENARIOS) {
      // biome-ignore lint/performance/noAwaitInLoops: one scenario at a time.
      check(scenario, await everyPath(scenario));
    }
    await assertUnknownTypeRefused();
  } finally {
    closeDb();
  }
});

async function cleanupPostgres(): Promise<void> {
  for (const table of ["records", "record_changes", "version_counter", "connectors"]) {
    // biome-ignore lint/performance/noAwaitInLoops: ordered cleanup.
    await postgresQuery(`DELETE FROM ${table} WHERE connector_id = $1`, [CONNECTOR_ID]).catch(() => undefined);
  }
}

const POSTGRES_URL = configuredPostgresTestUrl;
if (POSTGRES_URL) {
  // The session zone and the session DateStyle (which changes how a timestamp prints) must not change a verdict.
  const SESSIONS = [
    ["timezone=UTC", "UTC"],
    ["timezone=Pacific/Kiritimati", "Pacific/Kiritimati"],
    ["timezone=America/Los_Angeles", "America/Los_Angeles"],
    ["DateStyle=SQL,\\ MDY", "DateStyle SQL, MDY"],
    ["DateStyle=German", "DateStyle German"],
    ["DateStyle=Postgres", "DateStyle Postgres"],
  ] as const;
  for (const [option, label] of SESSIONS) {
    test(`Postgres session ${label}: the list and the single read give the in-process verdicts`, async () => {
      initDb(":memory:");
      const savedOptions = process.env.PGOPTIONS;
      process.env.PGOPTIONS = `-c ${option}`;
      await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
      try {
        await cleanupPostgres();
        await seed();
        for (const scenario of SCENARIOS) {
          // biome-ignore lint/performance/noAwaitInLoops: one scenario at a time.
          check(scenario, await everyPath(scenario));
        }
        await assertUnknownTypeRefused();
      } finally {
        await cleanupPostgres();
        await closePostgresStorage();
        closeDb();
        if (savedOptions === undefined) {
          delete process.env.PGOPTIONS;
        } else {
          process.env.PGOPTIONS = savedOptions;
        }
      }
    });
  }
} else {
  // biome-ignore lint/suspicious/noEmptyBlockStatements: intentional skip when no Postgres is configured.
  test("Postgres: type and leap-second parity (skipped: PDPP_TEST_POSTGRES_URL unset)", { skip: true }, () => {});
}
