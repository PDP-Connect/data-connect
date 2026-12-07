// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A date window in Explore asks the data source for that window. It used to fetch each stream's newest 50 records
 * with no window and drop the ones outside it afterwards, so a window older than those 50 listed nothing while the
 * chart above it counted records. These tests pin the two honest outcomes: the window's records are listed, or the
 * page says the window was cut short. A stream the window could not be searched in never reads as "no records".
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DashboardDataSource } from "../lib/data-source.ts";
import type { RefConnectorIdentitySummary } from "../lib/ref-client.ts";
import type { ConnectorManifest, RecordsPage } from "../lib/rs-client.ts";
import { assembleExplorerData, TIME_RANGE_LIMITS } from "./explore-data-assembler.ts";

const FIELD = "occurred_at";
const WINDOW = { since: "2026-12-04T08:00:00.000Z", until: "2026-12-05T08:00:00.000Z" } as const;
const notStubbed = () => Promise.reject(new Error("not stubbed"));

interface FakeRecord {
  at: string;
  id: string;
}

/** `count` records newer than the window (one a minute from Dec 6) and `inside` records inside it. */
function recordsAround(newer: number, inside: number): FakeRecord[] {
  const out: FakeRecord[] = [];
  for (let index = 0; index < newer; index += 1) {
    out.push({ at: new Date(Date.parse("2026-12-06T00:00:00.000Z") + index * 60_000).toISOString(), id: `newer-${index}` });
  }
  for (let index = 0; index < inside; index += 1) {
    out.push({ at: new Date(Date.parse("2026-12-04T12:00:00.000Z") + index * 60_000).toISOString(), id: `inside-${index}` });
  }
  // Newest first, as the source orders its pages.
  return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

interface QueryCall {
  cursor?: string;
  range?: { field: string; gte?: string; lt?: string };
}

interface StreamSpec {
  /**
   * How the source misbehaves: ignores the range it was sent, repeats a cursor, says more with no cursor, or never
   * answers. `hang` never answers even when told to stop (a read that cannot be cancelled); `hang-cancellable` answers
   * a stop by failing the read; `hang-after-first-page` serves one full page and then stalls like `hang-cancellable`.
   */
  behavior?: "hang" | "hang-after-first-page" | "hang-cancellable" | "ignore-range" | "no-cursor" | "repeat-cursor";
  declareRange?: boolean;
  name: string;
  records: FakeRecord[];
}

/** A record's fields: the time field, and a second date far from every window that no window should be read on. */
function recordData(record: FakeRecord): Record<string, string> {
  return { [FIELD]: record.at, other_at: "2020-01-01T00:00:00.000Z" };
}

function dataSource(opts: {
  /** Receives the name of each stream whose read was told to stop. */
  aborted?: string[];
  calls: QueryCall[];
  declareRange?: boolean;
  records?: FakeRecord[];
  streams?: StreamSpec[];
}): DashboardDataSource {
  const specs: StreamSpec[] = opts.streams ?? [
    { declareRange: opts.declareRange ?? true, name: "messages", records: opts.records ?? [] },
  ];
  const summary: RefConnectorIdentitySummary = {
    connection_id: "cin_mail",
    connector_display_name: "Mail",
    connector_id: "mail",
    connector_instance_id: "cin_mail",
    display_name: "Mail",
    membership_state: "complete",
    streams: specs.map((spec) => spec.name),
  };
  const manifest = {
    connector_id: "mail",
    streams: specs.map((spec) => ({
      consent_time_field: FIELD,
      name: spec.name,
      ...(spec.declareRange === false ? {} : { query: { range_filters: { [FIELD]: ["gte", "gt", "lte", "lt"] } } }),
    })),
  } as unknown as ConnectorManifest;
  return {
    aggregateRecordsByTime: notStubbed,
    getConnectorOverview: notStubbed,
    getDatasetSummary: notStubbed,
    getDeploymentDiagnostics: notStubbed,
    getGrantTimeline: notStubbed,
    getRecord: notStubbed,
    getRunTimeline: notStubbed,
    getStreamMetadata: (_connectorId: string, stream: string) => Promise.resolve({ name: stream, object: "stream_metadata" }),
    getTraceTimeline: notStubbed,
    isHybridRetrievalAdvertised: () => Promise.resolve(false),
    isSemanticRetrievalAdvertised: () => Promise.resolve(false),
    kind: "sandbox" as const,
    listConnectorManifests: async () => [manifest],
    listConnectorSummaries: (async () => ({
      data: [summary],
      has_more: false,
      object: "list",
    })) as unknown as DashboardDataSource["listConnectorSummaries"],
    listExploreRecordBuckets: notStubbed,
    listExploreTimeline: notStubbed,
    listGrants: notStubbed,
    listPendingApprovals: notStubbed,
    listRuns: notStubbed,
    listStreams: notStubbed,
    listTraces: notStubbed,
    queryRecords: (_connectorId: string, stream: string, queryOpts?: Record<string, unknown>) => {
      const spec = specs.find((one) => one.name === stream) as StreamSpec;
      // The window arrives as `{ [field]: { gte, lt } }`. Like the server, the fake accepts one range, on the field the
      // stream declares, with operators it declares; anything else is a 400. (The reference server's own parser reads the
      // encoded query in the reference-implementation suite: explore-time-range-window-server-parser.test.ts.)
      const rangeEntries = Object.entries((queryOpts?.range ?? {}) as Record<string, { gte?: string; lt?: string }>);
      if (rangeEntries.length > 1 || rangeEntries.some(([field]) => field !== FIELD)) {
        return Promise.reject(new Error(`Range filters are not declared for '${rangeEntries.map(([field]) => field).join(", ")}'`));
      }
      const [rangeField, rangeBounds] = rangeEntries[0] ?? [];
      if (rangeBounds && Object.keys(rangeBounds).some((operator) => !["gt", "gte", "lt", "lte"].includes(operator))) {
        return Promise.reject(new Error("Unsupported range operator"));
      }
      const call = {
        ...(typeof queryOpts?.cursor === "string" ? { cursor: queryOpts.cursor } : {}),
        ...(rangeField && rangeBounds ? { range: { field: rangeField, ...rangeBounds } } : {}),
      };
      opts.calls.push(call);
      const signal = queryOpts?.signal as AbortSignal | undefined;
      const stalls =
        spec.behavior === "hang" ||
        spec.behavior === "hang-cancellable" ||
        (spec.behavior === "hang-after-first-page" && call.cursor !== undefined);
      if (stalls) {
        return new Promise<RecordsPage>((_resolve, reject) => {
          const stop = () => {
            opts.aborted?.push(stream);
            if (spec.behavior !== "hang") {
              reject(new DOMException("The read was stopped", "AbortError"));
            }
          };
          if (signal?.aborted) {
            stop();
          } else {
            signal?.addEventListener("abort", stop, { once: true });
          }
        });
      }
      // The source honours a range filter when it is sent (unless it is the kind that ignores it).
      const range = spec.behavior === "ignore-range" ? undefined : call.range;
      const matching = spec.records.filter((record) => {
        // Filtered on the field the range names, as the server does; a record with no value there never matches.
        const ms = Date.parse(range ? (recordData(record)[range.field] ?? "") : record.at);
        return !range || (Number.isFinite(ms) && ((range.gte === undefined || ms >= Date.parse(range.gte)) && (range.lt === undefined || ms < Date.parse(range.lt))));
      });
      const limit = typeof queryOpts?.limit === "number" ? queryOpts.limit : 50;
      const start = call.cursor === "same" ? limit : call.cursor ? Number(call.cursor) : 0;
      const slice = matching.slice(start, start + limit);
      const more = start + limit < matching.length;
      let nextCursor = more ? String(start + limit) : undefined;
      if (spec.behavior === "repeat-cursor" && more) {
        nextCursor = "same";
      }
      if (spec.behavior === "no-cursor") {
        nextCursor = undefined;
      }
      return Promise.resolve({
        data: slice.map((record) => ({
          data: recordData(record),
          emitted_at: record.at,
          id: record.id,
          object: "record" as const,
          stream,
        })),
        has_more: more,
        ...(nextCursor ? { next_cursor: nextCursor } : {}),
        object: "list",
      } satisfies RecordsPage);
    },
    refSearch: notStubbed,
    searchRecordsHybrid: notStubbed,
    searchRecordsLexical: notStubbed,
    searchRecordsSemantic: notStubbed,
  } as unknown as DashboardDataSource;
}

test("a window older than the newest 50 records still lists the records inside it", async () => {
  const calls: QueryCall[] = [];
  const result = await assembleExplorerData(
    { ...WINDOW },
    dataSource({ calls, declareRange: true, records: recordsAround(120, 3) }),
    "https://rs.test"
  );
  assert.equal(result.lens, "time_range");
  assert.deepEqual(result.feed.map((entry) => entry.recordId).sort(), ["inside-0", "inside-1", "inside-2"]);
  // The window went to the source as a range on the stream's time field, [since, until).
  assert.deepEqual(calls[0]?.range, { field: FIELD, gte: WINDOW.since, lt: WINDOW.until });
  assert.equal(result.warnings.some((warning) => warning.code === "time_range_cut"), false);
});

test("a window with more records than one page is paged, and every record in it is listed", async () => {
  const calls: QueryCall[] = [];
  const result = await assembleExplorerData(
    { ...WINDOW },
    dataSource({ calls, declareRange: true, records: recordsAround(10, 120) }),
    "https://rs.test"
  );
  assert.equal(result.feed.length, 120);
  assert.ok(calls.length >= 3, "the window was read page by page");
  assert.equal(result.warnings.some((warning) => warning.code === "time_range_cut"), false);
});

test("a window too big for the per-source cap says it was cut short", async () => {
  const calls: QueryCall[] = [];
  const result = await assembleExplorerData(
    { ...WINDOW },
    dataSource({ calls, declareRange: true, records: recordsAround(0, 900) }),
    "https://rs.test"
  );
  assert.ok(result.feed.length > 0);
  assert.ok(result.feed.length < 900);
  const cut = result.warnings.find((warning) => warning.code === "time_range_cut");
  assert.ok(cut, "the page is told the window was cut");
  assert.match(cut.message, /Mail/);
});

test("a source that cannot filter by date and holds more than one page never reads as 'no records'", async () => {
  const calls: QueryCall[] = [];
  const result = await assembleExplorerData(
    { ...WINDOW },
    dataSource({ calls, declareRange: false, records: recordsAround(120, 3) }),
    "https://rs.test"
  );
  // Only the newest 50 could be read, none in the window: the answer is "could not search it all", not "none".
  assert.equal(calls[0]?.range, undefined);
  assert.equal(result.feed.length, 0);
  assert.ok(
    result.warnings.some((warning) => warning.code === "time_range_cut"),
    "an empty list from a cut read carries the cut notice"
  );
});

test("a date that is not on the calendar is dropped from the window, never rolled into the next month", async () => {
  const calls: QueryCall[] = [];
  const result = await assembleExplorerData(
    { since: "2026-02-30", until: "2026-13-01" },
    {
      ...dataSource({ calls, declareRange: true, records: recordsAround(0, 3) }),
      listExploreTimeline: async () =>
        ({
          data: [],
          has_more: false,
          new_since_snapshot: 0,
          next_cursor: null,
          object: "list",
          snapshot_at: "2026-12-05T00:00:00Z",
          upcoming: [],
          upcoming_has_more: false,
          upcoming_next_cursor: null,
          upcoming_total: 0,
        }) as never,
    },
    "https://rs.test"
  );
  assert.equal(result.since, "");
  assert.equal(result.until, "");
  assert.equal(result.lens, "recent");
  assert.equal(calls.length, 0, "no window was sent to any source");
});

const cutWarning = (result: Awaited<ReturnType<typeof assembleExplorerData>>) =>
  result.warnings.find((warning) => warning.code === "time_range_cut");

test("a source that says it filters by date but ignores the range is a cut window, never 'no records'", async () => {
  const calls: QueryCall[] = [];
  // It hands back only its newest records, none in the window, and says there is no more.
  const result = await assembleExplorerData(
    { ...WINDOW },
    dataSource({
      calls,
      streams: [{ behavior: "ignore-range", name: "messages", records: recordsAround(30, 0) }],
    }),
    "https://rs.test"
  );
  assert.equal(result.feed.length, 0);
  assert.ok(calls[0]?.range, "the range was sent");
  assert.match(cutWarning(result)?.message ?? "", /Mail · messages/);
});

test("a source that returns records outside the range it was sent keeps only the in-window ones and says it was cut", async () => {
  const calls: QueryCall[] = [];
  const result = await assembleExplorerData(
    { ...WINDOW },
    dataSource({
      calls,
      streams: [{ behavior: "ignore-range", name: "messages", records: recordsAround(5, 2) }],
    }),
    "https://rs.test"
  );
  assert.deepEqual(result.feed.map((entry) => entry.recordId).sort(), ["inside-0", "inside-1"]);
  assert.ok(cutWarning(result));
});

test("paging that comes back to a cursor already used stops, lists each record once, and says it was cut", async () => {
  const calls: QueryCall[] = [];
  const result = await assembleExplorerData(
    { ...WINDOW },
    dataSource({
      calls,
      streams: [{ behavior: "repeat-cursor", name: "messages", records: recordsAround(0, 400) }],
    }),
    "https://rs.test"
  );
  assert.ok(calls.length <= 3, `paging stopped (${calls.length} reads)`);
  const ids = result.feed.map((entry) => entry.recordId);
  assert.equal(new Set(ids).size, ids.length, "no record is listed twice");
  assert.ok(cutWarning(result));
});

test("a page that says there is more but gives no cursor stops and says it was cut", async () => {
  const calls: QueryCall[] = [];
  const result = await assembleExplorerData(
    { ...WINDOW },
    dataSource({ calls, streams: [{ behavior: "no-cursor", name: "messages", records: recordsAround(0, 120) }] }),
    "https://rs.test"
  );
  assert.equal(calls.length, 1);
  assert.equal(result.feed.length, 50);
  assert.ok(cutWarning(result));
});

test("the same record from a repeated page is listed once", async () => {
  const calls: QueryCall[] = [];
  const records = recordsAround(0, 3);
  const result = await assembleExplorerData(
    { ...WINDOW },
    dataSource({ calls, streams: [{ name: "messages", records: [...records, ...records] }] }),
    "https://rs.test"
  );
  assert.equal(result.feed.length, 3);
});

test("a request that runs past its deadline keeps the sources that finished and names the ones it cut", async () => {
  const saved = { ...TIME_RANGE_LIMITS };
  TIME_RANGE_LIMITS.concurrency = 1;
  TIME_RANGE_LIMITS.deadlineMs = 80;
  try {
    const calls: QueryCall[] = [];
    const result = await assembleExplorerData(
      { ...WINDOW },
      dataSource({
        calls,
        streams: [
          { name: "fast_a", records: recordsAround(0, 2) },
          { behavior: "hang", name: "stuck_b", records: [] },
          { behavior: "hang", name: "not_started_c", records: [] },
          { name: "never_started_d", records: recordsAround(0, 2) },
        ],
      }),
      "https://rs.test"
    );
    // The finished source is kept; both that hung and the one never started are named as cut.
    assert.deepEqual(
      result.feed.filter((entry) => entry.stream === "fast_a").map((entry) => entry.recordId).sort(),
      ["inside-0", "inside-1"]
    );
    const message = cutWarning(result)?.message ?? "";
    assert.match(message, /stuck_b/);
    assert.match(message, /not_started_c/);
    assert.match(message, /never_started_d/);
    assert.doesNotMatch(message, /fast_a/);
  } finally {
    Object.assign(TIME_RANGE_LIMITS, saved);
  }
});

test("a read still waiting at the deadline is told to stop, and a read that cannot be stopped does not hold the answer", async () => {
  const saved = { ...TIME_RANGE_LIMITS };
  TIME_RANGE_LIMITS.concurrency = 3;
  TIME_RANGE_LIMITS.deadlineMs = 60;
  try {
    const aborted: string[] = [];
    const result = await assembleExplorerData(
      { ...WINDOW },
      dataSource({
        aborted,
        calls: [],
        streams: [
          { name: "fast", records: recordsAround(0, 2) },
          { behavior: "hang-cancellable", name: "stuck_cancellable", records: [] },
          { behavior: "hang", name: "stuck_uncancellable", records: [] },
        ],
      }),
      "https://rs.test"
    );
    assert.deepEqual(aborted.sort(), ["stuck_cancellable", "stuck_uncancellable"]);
    assert.equal(result.feed.filter((entry) => entry.stream === "fast").length, 2);
    const message = cutWarning(result)?.message ?? "";
    assert.match(message, /stuck_cancellable/);
    assert.match(message, /stuck_uncancellable/);
  } finally {
    Object.assign(TIME_RANGE_LIMITS, saved);
  }
});

test("a source that sent some pages and then stalled keeps the rows already read, and is still marked cut", async () => {
  const saved = { ...TIME_RANGE_LIMITS };
  TIME_RANGE_LIMITS.deadlineMs = 60;
  try {
    const aborted: string[] = [];
    const result = await assembleExplorerData(
      { ...WINDOW },
      dataSource({
        aborted,
        calls: [],
        streams: [{ behavior: "hang-after-first-page", name: "messages", records: recordsAround(0, 120) }],
      }),
      "https://rs.test"
    );
    assert.equal(result.feed.length, 50, "the first page's rows are kept");
    assert.match(cutWarning(result)?.message ?? "", /Mail · messages/);
    assert.deepEqual(aborted, ["messages"]);
    assert.ok(
      result.streamSeeAllLinks.some((link) => link.stream === "messages"),
      "the cut source is offered in full"
    );
  } finally {
    Object.assign(TIME_RANGE_LIMITS, saved);
  }
});

test("no more than the allowed number of sources are read at once", async () => {
  const saved = { ...TIME_RANGE_LIMITS };
  TIME_RANGE_LIMITS.concurrency = 2;
  try {
    let live = 0;
    let peak = 0;
    const calls: QueryCall[] = [];
    const base = dataSource({
      calls,
      streams: ["a", "b", "c", "d", "e"].map((name) => ({ name, records: recordsAround(0, 1) })),
    });
    const counting: DashboardDataSource = {
      ...base,
      queryRecords: async (...args: Parameters<DashboardDataSource["queryRecords"]>) => {
        live += 1;
        peak = Math.max(peak, live);
        await new Promise((resolve) => setTimeout(resolve, 10));
        try {
          return await base.queryRecords(...args);
        } finally {
          live -= 1;
        }
      },
    };
    const result = await assembleExplorerData({ ...WINDOW }, counting, "https://rs.test");
    assert.equal(peak, 2);
    assert.equal(new Set(result.feed.map((entry) => entry.stream)).size, 5);
  } finally {
    Object.assign(TIME_RANGE_LIMITS, saved);
  }
});

test("a window sent as a range on another field, or with an operator the source does not take, is rejected rather than read as 'no records'", async () => {
  const source = dataSource({ calls: [], records: recordsAround(0, 3) });
  const read = (range: unknown) => source.queryRecords("mail", "messages", { range } as never);
  await assert.rejects(read({ other_at: { gte: WINDOW.since } }), /not declared for 'other_at'/);
  await assert.rejects(read({ [FIELD]: { gte: WINDOW.since }, other_at: { gte: WINDOW.since } }), /not declared/);
  await assert.rejects(read({ [FIELD]: { between: WINDOW.since } }), /Unsupported range operator/);
  assert.equal((await read({ [FIELD]: { gte: WINDOW.since, lt: WINDOW.until } })).data.length, 3);
  // A window on the other date would list nothing here: the fixture's other date is outside every window.
  assert.equal((await read({ [FIELD]: { gte: "2019-01-01T00:00:00.000Z", lt: "2021-01-01T00:00:00.000Z" } })).data.length, 0);
});
