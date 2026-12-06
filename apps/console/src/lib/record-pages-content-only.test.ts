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
  assert.deepEqual(selectNewestRecords(items, [], 8), []);
});
