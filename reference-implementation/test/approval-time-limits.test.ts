// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { approvalDateFacts, approvalTimeLimits } from "../vendor/display/src/index.ts";

const plain = (lines: string[]) => lines.map((line) => line.replaceAll("\u00a0", " "));

test("a date range says which end counts and what the date means", () => {
  assert.deepEqual(plain(approvalTimeLimits({ field: "sent_on", since: "2026-01-05", until: "2026-02-01" }, { meaning: "The day you sent it" })), [
    "From Jan 5, 2026 (included) up to Feb 1, 2026 (not included).",
    "Counted by Sent on: The day you sent it.",
  ]);
});

test("an instant keeps its written day, minute and offset", () => {
  assert.equal(
    plain(approvalTimeLimits({ field: "sent_at", since: "2026-01-05T00:00:00Z", until: "2026-02-01T23:30:15-05:00" }))[0],
    "From Jan 5, 2026 at 00:00 UTC (included) up to Feb 1, 2026 at 23:30:15 UTC-05:00 (not included).",
  );
});

test("one open end, and what the app can still see from outside the dates", () => {
  assert.deepEqual(plain(approvalTimeLimits({ field: "sent_on", since: "2026-01-05" }, { contentMayExceed: true, continuous: true })), [
    "From Jan 5, 2026 (included) onward, with new records as they arrive.",
    "Counted by Sent on: the date the source records.",
    "Some of these records can contain data from outside these dates.",
    "The app can see when a record leaves these dates because its own date changed.",
  ]);
  assert.equal(plain(approvalTimeLimits({ until: "2026-02-01" }))[0], "Up to Feb 1, 2026 (not included).");
});

test("a limit on a date the source can leave empty says that records without one are not included", () => {
  assert.equal(
    plain(approvalTimeLimits({ field: "sent_on", since: "2026-01-05" }, { undatedPossible: true })).at(-1),
    "Records without a date are not included.",
  );
});

test("no dates, no lines", () => {
  assert.deepEqual(approvalTimeLimits(null, { contentMayExceed: true, continuous: true, undatedPossible: true }), []);
});

test("a page where the person sets the dates says the same facts, and what an open end means", () => {
  const facts = approvalDateFacts({ contentMayExceed: true, continuous: true, endOpen: true, undatedPossible: true });
  assert.deepEqual(facts, [
    "Records without a date are not included.",
    "Some of these records can contain data from outside these dates.",
    "Without an end date, new records are included as they arrive.",
    "The app can see when a record leaves these dates because its own date changed.",
  ]);
  const stated = approvalTimeLimits({ field: "sent_on", since: "2026-01-05" }, { contentMayExceed: true, continuous: true, undatedPossible: true });
  for (const fact of facts.filter((line) => !line.startsWith("Without an end"))) assert.ok(stated.includes(fact), fact);
  assert.deepEqual(approvalDateFacts({}), []);
  assert.deepEqual(approvalDateFacts({ continuous: true }), ["The app can see when a record leaves these dates because its own date changed."]);
});
