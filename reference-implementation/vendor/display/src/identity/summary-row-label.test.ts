// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { grantRowLabel, runRowLabel, traceRowLabel } from "./summary-row-label.ts";

const RUN_ID_PATTERN = /run_\d/;
const RUN_PREFIX_PATTERN = /^run_/;

test("runRowLabel leads with the connector, never the run id", () => {
  const run = { connector_id: "northwind_ledger", source: { id: "cedar", kind: "connector" }, run_id: "run_1780463950373" };
  const label = runRowLabel(run);
  assert.equal(label, "Northwind Ledger");
  assert.ok(!RUN_ID_PATTERN.test(label));
});

test("runRowLabel falls back source -> provider -> 'Run'", () => {
  assert.equal(runRowLabel({ source: { id: "cedar-notebook", kind: "connector" } }), "Cedar Notebook");
  assert.equal(runRowLabel({ provider_id: "acme" }), "provider acme");
  assert.equal(runRowLabel({}), "Run");
  assert.equal(runRowLabel({ connector_id: "   " }), "Run");
});

test("runRowLabel uses the source display label without technical kind prefixes", () => {
  const label = runRowLabel({ source: { id: "cedar-notebook", kind: "connector" } });
  assert.equal(label, "Cedar Notebook");
  assert.ok(!label.includes(":"));
});

test("traceRowLabel prefers source, then provider, then client, then kind", () => {
  assert.equal(traceRowLabel({ source: { id: "cedar-notebook", kind: "connector" }, provider_id: "northwind_ledger" }), "Cedar Notebook");
  assert.equal(traceRowLabel({ provider_id: "northwind_ledger" }), "Northwind Ledger");
  assert.equal(traceRowLabel({ client: { client_name: "Claude" }, client_id: "cli_42" }), "Claude");
  assert.equal(traceRowLabel({ client_id: "abc123" }), "client abc123");
  assert.equal(traceRowLabel({ kinds: ["", "  ", "record.write"] }), "record.write");
  assert.equal(traceRowLabel({}), "Trace");
});

test("grantRowLabel prefers source, then connector, then client, then provider", () => {
  assert.equal(grantRowLabel({ source: { id: "cedar-notebook", kind: "connector" }, connector_id: "northwind_ledger" }), "Cedar Notebook");
  assert.equal(grantRowLabel({ connector_id: "northwind_ledger" }), "Northwind Ledger");
  assert.equal(grantRowLabel({ client: { client_name: "Claude" }, client_id: "cli_42" }), "Claude");
  assert.equal(grantRowLabel({ client_id: "cli_42" }), "client cli_42");
  assert.equal(grantRowLabel({ provider_id: "p9" }), "provider p9");
  assert.equal(grantRowLabel({}), "Grant");
});

test("no helper ever returns a raw artifact id", () => {
  const runId = "run_1780463950373";
  for (const label of [runRowLabel({}), traceRowLabel({}), grantRowLabel({})]) {
    assert.ok(!label.includes(runId));
    assert.ok(!RUN_PREFIX_PATTERN.test(label));
  }
});
