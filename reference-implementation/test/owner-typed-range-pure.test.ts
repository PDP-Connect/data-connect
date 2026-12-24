// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { compileRequestFilters, passesRequestFilters } from "../server/record-filters.ts";

function compiled(format: "date" | "date-time", operator: string, bound: string) {
  return compileRequestFilters({ observed: { [operator]: bound } }, {}, {
    schema: { properties: { observed: { type: "string", format } } },
    query: { range_filters: { observed: ["gte", "gt", "lte", "lt"] } },
  });
}

test("owner date-time ranges compare all fraction digits and offset-equivalent instants", () => {
  const bound = "2024-01-01T00:00:00.12345Z";
  const before = { observed: "2024-01-01T00:00:00.12344Z" };
  const equal = { observed: "2023-12-31T18:00:00.123450-06:00" };
  const after = { observed: "2024-01-01T00:00:00.12346Z" };
  for (const [operator, expected] of [
    ["gt", [false, false, true]], ["gte", [false, true, true]],
    ["lt", [true, false, false]], ["lte", [true, true, false]],
  ] as const) {
    assert.deepEqual([before, equal, after].map(row => passesRequestFilters(row, compiled("date-time", operator, bound))), expected);
  }
});

test("a stored value with no exact reading keeps the comparison the SQL paths make", () => {
  const times = compiled("date-time", "gte", "2023-01-01T00:00:00Z");
  assert.equal(passesRequestFilters({ observed: null }, times), false);
  assert.equal(passesRequestFilters({}, times), false);
  assert.equal(passesRequestFilters({ observed: "not a time" }, times), false);
  // Stored without a zone, or as a day alone: read as UTC, like the SQL paths.
  assert.equal(passesRequestFilters({ observed: "2024-01-01T00:00:00" }, times), true);
  assert.equal(passesRequestFilters({ observed: "2024-01-01" }, times), true);
  assert.throws(() => compiled("date", "gte", "2023-02-30"), { code: "invalid_request" });
  assert.throws(() => compiled("date-time", "gte", "2024-01-01T00:00:00"), { code: "invalid_request" });
});
