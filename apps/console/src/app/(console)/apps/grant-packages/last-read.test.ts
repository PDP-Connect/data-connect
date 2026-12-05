// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { newestKnownRead, readChildGrants } from "./last-read.ts";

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

test("a real earlier read beats a read dated after now, by however little; a read at now counts", () => {
  const real = "2026-12-05T11:00:00Z";
  const grants = (futureAt: string) => [{ grant_id: "a", last_at: real }, { grant_id: "b", last_at: futureAt }];
  for (const future of ["2026-12-06T13:00:00Z", "2026-12-05T12:06:00Z", "2026-12-05T12:01:00Z", "2026-12-05T12:00:00.001Z"]) {
    assert.equal(newestKnownRead(grants(future), children, NOW), real, future);
    assert.equal(newestKnownRead([...grants(future)].reverse(), children, NOW), real, future);
  }
  // Alone, it is no read at all.
  assert.equal(newestKnownRead([{ grant_id: "b", last_at: "2026-12-06T13:00:00Z" }], children, NOW), null);
  // Exactly now still happened; a same-day read is the newest.
  assert.equal(newestKnownRead(grants("2026-12-05T12:00:00Z"), children, NOW), "2026-12-05T12:00:00Z");
  assert.equal(newestKnownRead(grants("2026-12-05T11:30:00Z"), children, NOW), "2026-12-05T11:30:00Z");
});

// Risk: one request per child with no cap, one failure breaking the page, and a missing child quietly making
// "Last read" wrong. Oracle: what the reader returns for many children, a failing child and a missing child.
const read = (rows: Record<string, { grant_id: string; last_at: string | null } | "fails" | "missing">, onCall?: (id: string) => void) =>
  async (id: string) => {
    onCall?.(id);
    await new Promise((resolve) => setTimeout(resolve, 1));
    const row = rows[id];
    if (row === "fails") throw new Error("read failed");
    return { data: row && row !== "missing" ? [row] : [] };
  };

test("many children are read a few at a time, and all of them are read", async () => {
  const ids = Array.from({ length: 40 }, (_, index) => `g${index}`);
  const rows = Object.fromEntries(ids.map((id) => [id, { grant_id: id, last_at: null }]));
  let inFlight = 0;
  let peak = 0;
  const result = await readChildGrants(ids, async (id) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      return await read(rows)(id);
    } finally {
      inFlight -= 1;
    }
  }, 4);
  assert.equal(result.grants.length, 40);
  assert.equal(result.complete, true);
  assert.ok(peak <= 4, `peak ${peak}`);
});

test("a child that fails to read makes the answer incomplete without failing the others", async () => {
  const result = await readChildGrants(["a", "b"], read({ a: { grant_id: "a", last_at: "2026-12-01T00:00:00Z" }, b: "fails" }));
  assert.equal(result.complete, false);
  assert.deepEqual(result.grants.map((grant) => grant.grant_id), ["a"]);
});

test("a child the server does not return makes the answer incomplete", async () => {
  const result = await readChildGrants(["a", "b"], read({ a: { grant_id: "a", last_at: null }, b: "missing" }));
  assert.equal(result.complete, false);
});

test("a read that Next uses for redirects and not-found still escapes", async () => {
  const control = Object.assign(new Error("redirect"), { digest: "NEXT_REDIRECT;replace;/login;307;" });
  await assert.rejects(readChildGrants(["a"], async () => { throw control; }), (error) => error === control);
});

// Risk: the app's name came from whichever child answered first, so the label could change between loads.
test("children come back in the order they were given, whatever order they answer in", async () => {
  const ids = ["a", "b", "c", "d"];
  const delays: Record<string, number> = { a: 12, b: 1, c: 8, d: 3 };
  const result = await readChildGrants(ids, async (id) => {
    await new Promise((resolve) => setTimeout(resolve, delays[id]));
    return { data: [{ grant_id: id, last_at: null }] };
  }, 4);
  assert.deepEqual(result.grants.map((grant) => grant.grant_id), ids);
});
