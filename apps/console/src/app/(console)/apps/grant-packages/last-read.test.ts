// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { newestKnownRead } from "./last-read.ts";

const children = new Set(["a", "b", "c"]);
const NOW = Date.parse("2026-12-05T12:00:00Z");

test("one unread child does not hide a read another child made", () => {
  const grants = [
    { grant_id: "a", last_at: "2026-11-01T00:00:00Z" },
    { grant_id: "b", last_at: null },
    { grant_id: "c", last_at: "2026-12-01T00:00:00Z" },
  ];
  assert.equal(newestKnownRead(grants, children, NOW), "2026-12-01T00:00:00Z");
  assert.equal(newestKnownRead([...grants].reverse(), children, NOW), "2026-12-01T00:00:00Z");
});

test("a read is unknown only when no child was read; other packages' grants never count", () => {
  assert.equal(newestKnownRead([{ grant_id: "a", last_at: null }, { grant_id: "b", last_at: null }], children, NOW), null);
  assert.equal(newestKnownRead([], children, NOW), null);
  assert.equal(newestKnownRead([{ grant_id: "other", last_at: "2026-12-02T00:00:00Z" }], children, NOW), null);
});

test("the newest read is the latest instant, whatever the precision or offset", () => {
  // As text "…:00Z" sorts after "…:00.100Z" ('Z' > '.'), but the fractional one is 100 ms later.
  assert.equal(
    newestKnownRead([{ grant_id: "a", last_at: "2026-12-01T10:00:00Z" }, { grant_id: "b", last_at: "2026-12-01T10:00:00.100Z" }], children, NOW),
    "2026-12-01T10:00:00.100Z"
  );
  // 12:30 at +02:00 is 10:30 UTC, earlier than 11:00 UTC although it sorts later as text.
  assert.equal(
    newestKnownRead([{ grant_id: "a", last_at: "2026-12-01T12:30:00+02:00" }, { grant_id: "b", last_at: "2026-12-01T11:00:00Z" }], children, NOW),
    "2026-12-01T11:00:00Z"
  );
  assert.equal(newestKnownRead([{ grant_id: "a", last_at: "not a date" }, { grant_id: "b", last_at: "2026-12-01T11:00:00Z" }], children, NOW), "2026-12-01T11:00:00Z");
  assert.equal(newestKnownRead([{ grant_id: "a", last_at: "not a date" }], children, NOW), null);
});

test("a read dated in the future never outranks a real one, beyond a small clock-skew allowance", () => {
  const real = "2026-12-05T11:00:00Z";
  const grants = (futureAt: string) => [{ grant_id: "a", last_at: real }, { grant_id: "b", last_at: futureAt }];
  // 25 hours ahead is not a read that happened: the real one stands, in either order.
  assert.equal(newestKnownRead(grants("2026-12-06T13:00:00Z"), children, NOW), real);
  assert.equal(newestKnownRead([...grants("2026-12-06T13:00:00Z")].reverse(), children, NOW), real);
  // Alone, it is no read at all.
  assert.equal(newestKnownRead([{ grant_id: "b", last_at: "2026-12-06T13:00:00Z" }], children, NOW), null);
  // Within the allowance (a clock a minute ahead) it still counts; just past it, it does not.
  assert.equal(newestKnownRead(grants("2026-12-05T12:01:00Z"), children, NOW), "2026-12-05T12:01:00Z");
  assert.equal(newestKnownRead(grants("2026-12-05T12:06:00Z"), children, NOW), real);
  // A control: a normal read from the same day is the newest.
  assert.equal(newestKnownRead(grants("2026-12-05T11:30:00Z"), children, NOW), "2026-12-05T11:30:00Z");
});
