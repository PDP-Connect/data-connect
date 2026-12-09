// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { currentSourceWords } from "../../history/current-source-words.ts";
import { buildSourcesDemoSummaries } from "../../sources/sources-demo-data.ts";
import { toSourceInstanceView } from "../../sources/sources-view-model.ts";
import type { RefConnectorStreamRecord, RefConnectorSummary } from "../../lib/ref-client.ts";
import { oneSyncPractice, runCountSentence, storedSourceCountSentence } from "./one-sync-model.ts";

test("a finished run states its plain count", () => {
  assert.equal(runCountSentence("finished", 7000), "Copied 7,000 records.");
  assert.equal(runCountSentence("finished", 1), "Copied 1 record.");
  assert.equal(runCountSentence("finished", 0), "Nothing to copy.");
});

test("an interrupted run never states a count it cannot vouch for", () => {
  assert.equal(runCountSentence("interrupted", 7000), "Copied at least 7,000 records.");
  assert.equal(runCountSentence("interrupted", 1), "Copied at least 1 record.");
  assert.equal(runCountSentence("interrupted", 0), null, "no count reported before the cut is not 'nothing to copy'");
  assert.equal(runCountSentence("finished", 0), "Nothing to copy.");
});

const tally = (stream: string, count_state: RefConnectorStreamRecord["count_state"], record_count: number, retained_record_count = 0) =>
  ({ stream, count_state, record_count, retained_record_count, last_updated: null });

function modelFor(totals: Pick<RefConnectorSummary, "total_records" | "total_records_state" | "stream_records">) {
  const [base] = buildSourcesDemoSummaries("mixed");
  assert.ok(base);
  const row = { ...base, ...totals, connector_id: "northwind", streams: ["messages", "threads", "attachments"] };
  const source = { id: row.connector_instance_id || row.connection_id, connector: row.connector_id, name: "Northwind" };
  return { row, run: { ...oneSyncPractice("syncing"), currentSource: { ...source, ...currentSourceWords(row, source, [source]) } } };
}

test("a syncing run and the Data sources row use the same held count, never a false zero", () => {
  const { row, run } = modelFor({
    total_records: 0, total_records_state: "known_zero",
    stream_records: [tally("messages", "known_zero", 0, 300)],
  });
  const dataSources = toSourceInstanceView(row);
  assert.equal(dataSources.totalRecords, 300);
  assert.ok(dataSources.accountLine.includes("300 records"));
  assert.match(dataSources.recordsLabel, /300/);
  assert.equal(storedSourceCountSentence(run), "300 records in Northwind.");
});

test("a syncing run uses the authoritative total and the shared count format", () => {
  const { row, run } = modelFor({
    total_records: 12_900, total_records_state: "known",
    stream_records: [tally("messages", "known", 10), tally("threads", "known_zero", 0)],
  });
  assert.equal(storedSourceCountSentence(run), "12,900 records in Northwind.");
  assert.equal(toSourceInstanceView(row).totalRecords, 12_900);
  assert.ok(toSourceInstanceView(row).accountLine.includes(`${(12_900).toLocaleString()} records`));
  assert.equal(storedSourceCountSentence({ ...run, outcome: "finished" }), null);
});

test("a mixed known, known-zero and stale source has no current total when its aggregate is stale", () => {
  const { run } = modelFor({
    total_records: 160, total_records_state: "stale",
    stream_records: [tally("messages", "known", 160), tally("threads", "known_zero", 0), tally("attachments", "stale", 20)],
  });
  assert.equal(storedSourceCountSentence(run), null);
  assert.equal(storedSourceCountSentence(oneSyncPractice("syncing")), null);
  const empty = modelFor({ total_records: 0, total_records_state: "known_zero",
    stream_records: [tally("messages", "known_zero", 0)] });
  assert.equal(storedSourceCountSentence(empty.run), "0 records in Northwind.");
  const single = modelFor({ total_records: 1, total_records_state: "known",
    stream_records: [tally("messages", "known", 1)] });
  assert.equal(storedSourceCountSentence(single.run), "1 record in Northwind.");
});
