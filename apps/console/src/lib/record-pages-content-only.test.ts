// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { selectNewestRecords } from "../app/(console)/sources/[connector]/newest-records.ts";

test("newest records takes only event-time kinds before applying its row limit", () => {
  const streams = [
    { name: "profile", schema: { properties: { updated: { format: "date-time" } } } },
    { name: "messages", schema: { properties: { sent: { format: "date-time", x_pdpp_role: "event-time" } } } },
    { name: "profile_date", schema: { properties: { birthday: { format: "date" } } } },
  ];
  const items = [
    { stream: "profile", id: "profile" },
    { stream: "profile_date", id: "birthday" },
    { stream: "messages", id: "a" },
    { stream: "messages", id: "b" },
  ];
  assert.deepEqual(selectNewestRecords(items, streams, 1), [items[2]]);
  // No kind declares event time, or the schema is unknown: the list is not emptied.
  assert.deepEqual(selectNewestRecords(items, [], 2), items.slice(0, 2));
  assert.deepEqual(selectNewestRecords(items, streams.slice(0, 1), 8), items);
  // The shared role parser's trimming applies.
  assert.deepEqual(selectNewestRecords(items, [{ name: "messages", schema: { properties: { sent: { x_pdpp_role: " event-time " } } } }], 8), items.slice(2));
});
