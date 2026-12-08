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
    "function read({ total_records }) { return total_records; }"
  ]) {
    assert.notEqual(rule.violations(snippet, file).length, 0, snippet);
  }
});

test("source: total-records permits delegates, unrelated expressions, and comments", () => {
  for (const snippet of [
    "const { total_records_state } = source;",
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
