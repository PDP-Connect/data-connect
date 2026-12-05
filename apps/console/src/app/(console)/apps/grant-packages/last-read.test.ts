// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { newestKnownRead } from "./last-read.ts";

const children = new Set(["a", "b", "c"]);

test("one unread child does not hide a read another child made", () => {
  const grants = [
    { grant_id: "a", last_at: "2026-11-01T00:00:00Z" },
    { grant_id: "b", last_at: null },
    { grant_id: "c", last_at: "2026-12-01T00:00:00Z" },
  ];
  assert.equal(newestKnownRead(grants, children), "2026-12-01T00:00:00Z");
  assert.equal(newestKnownRead([...grants].reverse(), children), "2026-12-01T00:00:00Z");
});

test("a read is unknown only when no child was read; other packages' grants never count", () => {
  assert.equal(newestKnownRead([{ grant_id: "a", last_at: null }, { grant_id: "b", last_at: null }], children), null);
  assert.equal(newestKnownRead([], children), null);
  assert.equal(newestKnownRead([{ grant_id: "other", last_at: "2026-12-02T00:00:00Z" }], children), null);
});
