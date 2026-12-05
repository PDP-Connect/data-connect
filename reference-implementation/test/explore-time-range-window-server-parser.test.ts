// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { recordFilterParams } from "../../apps/console/src/app/(console)/lib/record-filter-params.ts";
import { compileRequestFilters, passesRequestFilters } from "../server/record-filters.ts";
import "../vendor/operator-ui/css-stub-register.ts";
import type { DashboardDataSource } from "../vendor/operator-ui/src/lib/data-source.ts";
import type { RecordsPage } from "../vendor/operator-ui/src/lib/rs-client.ts";

// Risk: Explore sends its date window to the source in a shape the source would not accept (a field the stream
// does not declare, a shape the filter parser rejects), and a fake that accepts anything lets that pass.
// Oracle: the query the console really encodes, read by the resource server's own parser and filter, on a stream
// with a second date that must not be the one searched.

// The assembler pulls in component sources that import CSS: load it once the stub is registered.
const { assembleExplorerData } = await import("../vendor/operator-ui/src/explore/explore-data-assembler.ts");

const qs = createRequire(import.meta.url)("qs") as { parse: (raw: string) => Record<string, unknown> };

const WINDOW = { since: "2026-12-04T08:00:00.000Z", until: "2026-12-05T08:00:00.000Z" } as const;
const notStubbed = () => Promise.reject(new Error("not stubbed"));
const DATE_TIME = { format: "date-time", type: "string" };

interface Row {
  id: string;
  /** The stream's consent time field. */
  occurred_at: string;
  /** A second date on the record: not declared as filterable. */
  ingested_at: string;
}

const manifestStream = (declared: Record<string, string[]>, properties: Record<string, unknown> = { ingested_at: DATE_TIME, occurred_at: DATE_TIME }) => ({
  consent_time_field: "occurred_at",
  name: "messages",
  query: { range_filters: declared },
  schema: { properties },
});

const ROWS: Row[] = [
  { id: "inside", ingested_at: "2026-11-01T00:00:00.000Z", occurred_at: "2026-12-04T12:00:00.000Z" },
  { id: "ingested-inside-only", ingested_at: "2026-12-04T12:00:00.000Z", occurred_at: "2026-10-01T00:00:00.000Z" },
  { id: "after", ingested_at: "2026-12-04T12:00:00.000Z", occurred_at: "2026-12-06T00:00:00.000Z" },
];

/** A source that reads a records query the way the resource server does: encode, parse with qs, compile, filter. */
function serverSource(stream: ReturnType<typeof manifestStream>, rows: Row[] = ROWS, sent: string[] = []): DashboardDataSource {
  const summary = {
    connection_id: "cin_mail",
    connector_display_name: "Mail",
    connector_id: "mail",
    connector_instance_id: "cin_mail",
    display_name: "Mail",
    membership_state: "complete",
    streams: ["messages"],
  };
  return {
    getStreamMetadata: (_connectorId: string, name: string) => Promise.resolve({ name, object: "stream_metadata" }),
    isHybridRetrievalAdvertised: () => Promise.resolve(false),
    isSemanticRetrievalAdvertised: () => Promise.resolve(false),
    kind: "sandbox" as const,
    listConnectorManifests: async () => [{ connector_id: "mail", streams: [stream] }],
    listConnectorSummaries: async () => ({ data: [summary], has_more: false, object: "list" }),
    queryRecords: (_connectorId: string, _name: string, opts: Parameters<DashboardDataSource["queryRecords"]>[2] = {}) => {
      const query = new URLSearchParams(recordFilterParams(opts)).toString();
      sent.push(decodeURIComponent(query));
      // Throws what the server answers 400 for: an unknown field, an undeclared range or operator, a bad value.
      const filters = compileRequestFilters(qs.parse(query).filter, {} as never, stream as never);
      const matching = rows.filter((row) => passesRequestFilters(row, filters));
      return Promise.resolve({
        data: matching.map((row) => ({ data: { ...row }, emitted_at: row.occurred_at, id: row.id, object: "record" as const, stream: "messages" })),
        has_more: false,
        object: "list",
      } satisfies RecordsPage);
    },
  } as unknown as DashboardDataSource;
}

const ALL_OPERATORS = ["gte", "gt", "lte", "lt"];

test("the window the console sends is accepted by the server's parser, and lists the records dated inside it on the time field", async () => {
  const sent: string[] = [];
  const result = await assembleExplorerData({ ...WINDOW }, serverSource(manifestStream({ occurred_at: ALL_OPERATORS }), ROWS, sent), "https://rs.test");
  assert.deepEqual(result.feed.map((entry) => entry.recordId), ["inside"], "the record whose other date is inside the window is not listed");
  assert.deepEqual(sent, [`filter[occurred_at][gte]=${WINDOW.since}&filter[occurred_at][lt]=${WINDOW.until}`]);
});

test("the server's parser rejects a range on a field the stream does not declare, and one in a shape it does not accept", () => {
  const stream = manifestStream({ occurred_at: ALL_OPERATORS });
  const parse = (params: Record<string, string>) => compileRequestFilters(qs.parse(new URLSearchParams(params).toString()).filter, {} as never, stream as never);
  assert.throws(() => parse(recordFilterParams({ range: { ingested_at: { gte: WINDOW.since } } })), /not declared for 'ingested_at'/);
  assert.throws(() => parse(recordFilterParams({ range: { occurred_at: { gte: "yesterday" } } })), /Invalid date value/);
  assert.throws(() => parse(recordFilterParams({ range: { occurred_at: { gte: WINDOW.since, ne: WINDOW.until } as never } })), /Unsupported range operator 'ne'/);
  assert.throws(() => parse(recordFilterParams({ range: { missing_at: { gte: WINDOW.since } } })), /Unknown field: missing_at/);
  assert.doesNotThrow(() => parse(recordFilterParams({ range: { occurred_at: { gte: WINDOW.since, lt: WINDOW.until } } })));
});

test("a stream whose time field the server cannot filter on never reads as 'no records'", async () => {
  // The manifest declares the range, but the stream's schema has no such field: the server answers 400 Unknown field.
  const stream = manifestStream({ occurred_at: ALL_OPERATORS }, { ingested_at: DATE_TIME });
  const result = await assembleExplorerData({ ...WINDOW }, serverSource(stream), "https://rs.test");
  assert.equal(result.feed.length, 0);
  assert.ok(result.warnings.length > 0, "the page says the source could not be searched");
});
