// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { reportInvalidRecordTime } from "../server/invalid-record-time.ts";

const PREFIX = "[records] a stored value is not a date, so reads limited by time leave the record out: ";

function linesOf(t: test.TestContext, stream: string, values: readonly unknown[]): Record<string, unknown>[] {
  const warn = t.mock.method(console, "warn", () => undefined);
  for (const [index, value] of values.entries()) {
    reportInvalidRecordTime({ connectorId: "c", data: { at: value }, field: "at", recordKey: `r${index}`, stream });
  }
  const lines = warn.mock.calls.map(({ arguments: [line] }) => String(line));
  warn.mock.restore();
  assert.ok(lines.every((line) => line.startsWith(PREFIX)));
  return lines.map((line) => JSON.parse(line.slice(PREFIX.length)) as Record<string, unknown>);
}

test("a saved value that is no date is reported by record and field, without the value", (t) => {
  const lines = linesOf(t, "bad", ["2026-01-02T03:04:05Z", "2026-01-02", null, undefined, "not a date"]);
  assert.deepEqual(lines, [{ connector: "c", stream: "bad", record: "r4", field: "at" }]);
});

test("a record is named once and a stream names at most twenty", (t) => {
  assert.equal(linesOf(t, "again", ["no"]).length, 1);
  assert.equal(linesOf(t, "again", ["no"]).length, 0);
  const many = linesOf(t, "many", Array.from({ length: 50 }, () => "no"));
  assert.equal(many.length, 20);
  assert.equal(many.at(-1)?.further_records_not_named, true);
});
