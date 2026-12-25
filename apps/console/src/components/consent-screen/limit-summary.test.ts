// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { grantedKindLimits, limitSummary } from "./limit-summary.ts";

const notes = { schema: { properties: { body: {}, id: {}, title: {} } } };
const words = (...args: Parameters<typeof grantedKindLimits>) =>
  grantedKindLimits(...args).map((limits) => limitSummary(limits, "en-US").replace(/\u00a0/g, " "));

test("a grant reads back in the words the person saw while they chose the limits", () => {
  // The picker's own state: two of three fields, Dec 2 to Dec 12.
  const chosen = limitSummary({ selectedFields: 2, totalFields: 3, since: "2026-12-02", until: "2026-12-12" }, "en-US").replace(/\u00a0/g, " ");
  assert.equal(chosen, "2 of 3 fields \u00b7 from Dec 2, 2026 \u00b7 through Dec 12, 2026");
  const fields = ["id", "title"];
  assert.deepEqual(words([{ fields, since: "2026-12-02T00:00:00.000Z", until: "2026-12-13T00:00:00.000Z" }], notes), [chosen]);
  assert.deepEqual(words([{ fields, since: "2026-12-02", until: "2026-12-13" }], notes), [chosen], "a date field's bounds are whole days");
});

test("a grant that lists every field limits nothing, also beside a narrower one", () => {
  const every = { fields: ["body", "id", "title"] };
  assert.deepEqual(words([every], notes), []);
  assert.deepEqual(words([{ fields: ["id"] }, every], notes), []);
  assert.deepEqual(words(undefined, notes), []);
});

test("a bound inside a day keeps its time, and an unread declaration still says how many fields", () => {
  assert.deepEqual(words([{ since: "2026-12-02T14:30:00Z", until: "2026-12-05T09:00:00Z" }], notes), ["from Dec 2, 2026 at 14:30 UTC \u00b7 up to Dec 5, 2026 at 09:00 UTC"]);
  assert.deepEqual(words([{ fields: ["id", "title"], records: 1 }], undefined), ["2 fields \u00b7 only 1 specific record"]);
});
