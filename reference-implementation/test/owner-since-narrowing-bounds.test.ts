// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An owner who tightens the start date on the consent page is held to the same
 * rules as a request that names the range (Core): the bound has the type of the
 * stream's `consent_time_field`, and `since` is before `until`.
 * The route-level cases (a time field that is a date-time) are in
 * `batch-consent-per-source-gate.test.ts`; the shipped consent route has no
 * date-typed stream in its fixtures, so the date form is pinned here.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { applySinceNarrowing, applyUntilNarrowing } from "../server/auth.ts";

type Stream = Parameters<typeof applySinceNarrowing>[0];

const dated = (): Stream => ({
  fields: ["id"],
  name: "days",
  time_constraint: { field: "day", since: "2026-01-01", type: "date", until: "2026-06-01" },
});
const timed = (): Stream => ({
  fields: ["id"],
  name: "events",
  time_constraint: { field: "at", since: "2026-01-01T00:00:00Z", type: "date-time", until: "2026-06-01T00:00:00Z" },
});

test("a date field takes a later full-date and keeps its type", () => {
  const stream = dated();
  applySinceNarrowing(stream, "2026-03-01", "Payroll");
  assert.deepEqual(stream.time_constraint, { field: "day", since: "2026-03-01", type: "date", until: "2026-06-01" });
});

test("a date field refuses an instant, a start at the end, and a start after the end", () => {
  for (const since of ["2026-03-01T00:00:00Z", "2026-06-01", "2026-07-01"]) {
    assert.throws(() => applySinceNarrowing(dated(), since, "Payroll"), /invalid_request|must be|before the staged end/u, since);
  }
});

test("a date-time field refuses a bare day", () => {
  assert.throws(() => applySinceNarrowing(timed(), "2026-03-01", "Events"), /date-time/u);
  const stream = timed();
  applySinceNarrowing(stream, "2026-03-01T00:00:00Z", "Events");
  assert.equal(stream.time_constraint?.since, "2026-03-01T00:00:00Z");
});

test("a constraint staged before the type existed takes its form from the staged bound", () => {
  const legacy: Stream = { fields: ["id"], name: "days", time_constraint: { field: "day", since: "2026-01-01" } };
  assert.throws(() => applySinceNarrowing(structuredClone(legacy), "2026-03-01T00:00:00Z", "Payroll"), /full-date/u);
  applySinceNarrowing(legacy, "2026-03-01", "Payroll");
  assert.equal(legacy.time_constraint?.since, "2026-03-01");
});

test("a staged bound that cannot be read refuses the narrowing instead of skipping the checks", () => {
  for (const [since, until] of [
    ["not a date", "2026-06-01"],
    ["2026-01-01", "not a date"],
  ] as [string, string][]) {
    const stream = dated();
    stream.time_constraint = { ...stream.time_constraint, field: "day", since, until, type: "date" };
    assert.throws(() => applySinceNarrowing(stream, "2026-03-01", "Payroll"), /cannot be read/u, `${since} ${until}`);
  }
});

test("a staged date-time without an offset is refused; no timezone is inferred", () => {
  const stream = timed();
  stream.time_constraint = { ...stream.time_constraint, field: "at", since: "2026-01-01T00:00:00", type: "date-time" };
  const untouched = structuredClone(stream);
  assert.throws(
    () => applySinceNarrowing(stream, "2026-01-01T00:00:00Z", "Events"),
    /staged bound.*cannot be read/u
  );
  assert.deepEqual(stream, untouched);
});

test("the end of the window takes an earlier bound and refuses a later one or one at the start", () => {
  const stream = dated();
  applyUntilNarrowing(stream, "2026-03-01", "Payroll");
  assert.deepEqual(stream.time_constraint, { field: "day", since: "2026-01-01", type: "date", until: "2026-03-01" });
  for (const until of ["2026-07-01", "2026-01-01", "2026-03-01T00:00:00Z"]) {
    assert.throws(() => applyUntilNarrowing(dated(), until, "Payroll"), /widening|must be/u, until);
  }
  const open: Stream = { fields: ["id"], name: "events" };
  assert.throws(() => applyUntilNarrowing(open, "2026-03-01T00:00:00Z", "Events"), /no time bound/u);
});
