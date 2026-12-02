// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { buildRecordProjectionFromRetainedRows } from "../server/ref-control.ts";

// A connector-wide read gets one row per (instance, stream). The same stream
// on two instances must merge: counts add, last_updated is the newest non-null.
const OLDER = "2026-01-01T00:00:00.000Z";
const NEWER = "2026-02-01T00:00:00.000Z";

for (const order of ["newest-first", "oldest-first"] as const) {
  test(`same stream on two instances merges counts and newest timestamp (${order})`, () => {
    const newer = { connector_instance_id: "cin_a", last_updated: NEWER, record_count: 2, stream: "orders" };
    const older = { connector_instance_id: "cin_b", last_updated: OLDER, record_count: 3, stream: "orders" };
    const projection = buildRecordProjectionFromRetainedRows({
      retainedBytes: null,
      retainedSizeReliable: false,
      rows: order === "newest-first" ? [newer, older] : [older, newer],
    });
    const orders = projection.byStream.get("orders");
    assert.equal(orders?.record_count, 5);
    assert.equal(orders?.last_updated, NEWER);
    assert.equal(projection.totalRecords, 5);
  });
}

test("a null timestamp on one instance does not hide the other's", () => {
  const projection = buildRecordProjectionFromRetainedRows({
    retainedBytes: null,
    retainedSizeReliable: false,
    rows: [
      { last_updated: OLDER, record_count: 1, stream: "orders" },
      { last_updated: null, record_count: 4, stream: "orders" },
    ],
  });
  assert.equal(projection.byStream.get("orders")?.record_count, 5);
  assert.equal(projection.byStream.get("orders")?.last_updated, OLDER);
});

test("single-instance streams are unchanged", () => {
  const projection = buildRecordProjectionFromRetainedRows({
    retainedBytes: null,
    retainedSizeReliable: false,
    rows: [{ last_updated: null, record_count: 7, stream: "orders" }],
  });
  assert.equal(projection.byStream.get("orders")?.record_count, 7);
  assert.equal(projection.byStream.get("orders")?.last_updated, null);
});
