// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./total-records.rule.ts";

const file = "apps/console/src/app/(console)/example.ts";
defineScanRule(rule);

test("source: total-records reports inline copies outside the wording or evidence home", () => {
  for (const snippet of [
    "const value = source.total_records;",
    "const value = source?.total_records;",
    "const { total_records: count } = source;",
    "const value = source['total_records'];",
    "function read({ total_records }) { return total_records; }",
    // A `_state` on the same line, or of another object, is no guard.
    "const count = row.total_records; const state = row.total_records_state;",
    "const view = { count: a.total_records, state: b.total_records_state };",
    "const n = a.total_records + (b.total_records_state ? 1 : 0);",
    "const { total_records } = source; const state = source.total_records_state;",
    "const text = <p>{summary.total_records}</p>;"
  ]) {
    assert.notEqual(rule.violations(snippet, file).length, 0, snippet);
  }
});

test("source: total-records permits delegates, unrelated expressions, and comments", () => {
  for (const snippet of [
    "const { total_records_state } = source;",
    // Value and state of the same object travel together.
    "return {\n  totalRecords: row.total_records,\n  totalRecordsState: row.total_records_state,\n};",
    "const { total_records, total_records_state } = source;",
    "const text = authoritative(a?.total_records_state) ? a.total_records.toLocaleString() : 'unavailable';",
    "const value = isTotalRecordsAuthoritative(state) ? count : null;",
    "const field = 'total_records';",
    "function write() { return { total_records: 12 }; }",
    "const row = summary({ connection_id: 'c', total_records: 48201 });",
    "const text = formatTotalRecordsLabel(summary.total_records, summary.total_records_state, 'records');",
    "// const value = source.total_records;"
  ]) {
    assert.deepEqual(rule.violations(snippet, file), [], snippet);
  }
});
