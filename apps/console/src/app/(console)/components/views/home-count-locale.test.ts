// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { homeActivityLine } from "./home-activity.ts";
import { homeMoreRecords, homeSourcesSummary } from "./home-copy.ts";

test("Home record and source numbers follow the reader locale without changing the wording", () => {
  const language = "de-DE";
  const input = { apps: null, counts: null, now: 0, offset: 0, clock: null, person: { language, zone: 0 } };
  const records = { records: 1234, sources: 1234, partial: false };
  assert.equal(homeActivityLine({ ...input, records }), "1.234 new records today from 1.234 data sources.");
  assert.equal(homeActivityLine({ ...input, records: { ...records, partial: true } }), "At least 1.234 new records today.");
  assert.equal(homeSourcesSummary(1234, 1024, language), "1.234 data sources · 1.024 synced today");
  assert.equal(homeMoreRecords(1234, "Oura", true, language), "and at least 1.234 more from Oura");
  assert.equal(homeSourcesSummary(1, null, language), "1 data source");
});
