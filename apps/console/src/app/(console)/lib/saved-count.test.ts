// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Records older than the source's start date are sent by the connector and not saved. A screen never says they
// were copied, and a sync that sent them still reads as complete.
import assert from "node:assert/strict";
import test from "node:test";
import { formatStreamCollectionFacts } from "./collection-report.ts";
import type { RefCollectionReportEntry } from "./ref-client.ts";
import { sourceKindLine } from "./source-kind-line.ts";

const entry = (extra: Partial<RefCollectionReportEntry>): RefCollectionReportEntry => ({
  checkpoint: "committed",
  collected: 3,
  considered: "unknown",
  coverage_condition: "unknown",
  forward_disposition: "none" as RefCollectionReportEntry["forward_disposition"],
  pending_detail_gaps: 0,
  skipped: null,
  stream: "people",
  ...extra,
});
const line = (dropped: number | undefined, from: "report" | "receipt") => {
  const row = { collected: 3, stream: "people", ...(dropped ? { records_before_start_date: dropped } : {}) };
  return sourceKindLine(
    {
      collection_report: from === "report" ? [entry(row)] : null,
      last_run: from === "receipt" ? { collection_facts: { streams: [row] } } : null,
      stream_records: [{ record_count: 0, stream: "people" }],
    } as unknown as Parameters<typeof sourceKindLine>[0],
    "people"
  ).line;
};

test("a kind whose records were all before the start date does not say that it has records", () => {
  for (const from of ["report", "receipt"] as const) {
    assert.equal(line(3, from), "None");
    assert.equal(line(1, from), "2 records");
    assert.equal(line(undefined, from), "3 records");
  }
});

test("the count of a sync leaves them out, and its share of what it looked at does not", () => {
  const label = (extra: Partial<RefCollectionReportEntry>) =>
    formatStreamCollectionFacts(entry({ records_before_start_date: 2, ...extra })).countsLabel;
  assert.equal(label({}), "1 collected · considered unknown");
  assert.equal(label({ considered: 3, covered: 3 }), "3 / 3 covered · 1 collected");
  assert.equal(label({ considered: 3 }), "3 / 3 collected");
});
