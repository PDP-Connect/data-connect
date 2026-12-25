// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createLastKnownList } from "../server/last-known-list.ts";

/** Reads that end when the test says so. */
function controlledReads(patienceMs: number, maxReads = 3) {
  const open: { id: string; answer: (rows: string[]) => void; fail: (error: Error) => void }[] = [];
  const list = createLastKnownList<string>({
    maxReads,
    patienceMs,
    read: (id) => new Promise((answer, fail) => open.push({ id, answer, fail })),
  });
  return { list, open };
}

test("a quick read gives the current list, also when it became shorter", async () => {
  const rows = new Map([["a", ["one", "two"]], ["b", ["three"]]]);
  const list = createLastKnownList<string>({ maxReads: 1, patienceMs: 10_000, read: async (id) => rows.get(id) ?? [] });
  assert.deepEqual(await list(["a", "b", "a"]), ["one", "two", "three"]);
  rows.set("a", []);
  assert.deepEqual(await list(["a", "b"]), ["three"]);
  assert.deepEqual(await list([]), []);
});

test("while a read is slow, every caller gets the last list and they share that one read", async () => {
  const { list, open } = controlledReads(1);
  const first = list(["a"]);
  open[0]?.answer(["old"]);
  assert.deepEqual(await first, ["old"]);

  const answers = await Promise.all(Array.from({ length: 20 }, () => list(["a"])));
  assert.deepEqual(answers, Array.from({ length: 20 }, () => ["old"]));
  assert.equal(open.length, 2, "twenty callers started one read");

  open[1]?.answer(["new"]);
  await new Promise((resolve) => setImmediate(resolve));
  const later = list(["a"]);
  open[2]?.answer(["newest"]);
  assert.deepEqual(await later, ["newest"], "the next read starts after the slow one ended");
});

test("without an earlier list the caller waits, and another id is not held up", async () => {
  const { list, open } = controlledReads(1);
  let answered = false;
  const slow = list(["slow"]).then((rows) => {
    answered = true;
    return rows;
  });
  const quick = list(["quick"]);
  assert.deepEqual(open.map(({ id }) => id), ["slow", "quick"]);
  open[1]?.answer(["here"]);
  assert.deepEqual(await quick, ["here"]);
  assert.equal(answered, false);
  open[0]?.answer(["at last"]);
  assert.deepEqual(await slow, ["at last"]);
});

test("a failed read fails its callers and is tried again; a failure after the answer stays quiet", async () => {
  const { list, open } = controlledReads(1);
  const failing = list(["a"]);
  open[0]?.fail(new Error("no connection"));
  await assert.rejects(failing, /no connection/);

  const again = list(["a"]);
  open[1]?.answer(["one"]);
  assert.deepEqual(await again, ["one"]);

  assert.deepEqual(await list(["a"]), ["one"]);
  open[2]?.fail(new Error("too late"));
  await new Promise((resolve) => setImmediate(resolve));
  const recovered = list(["a"]);
  open[3]?.answer(["two"]);
  assert.deepEqual(await recovered, ["two"]);
});

test("many slow ids never hold more than the allowed number of reads, also with several callers", async () => {
  const { list, open } = controlledReads(1);
  const ids = Array.from({ length: 25 }, (_, index) => `id-${index}`);
  const callers = [list(ids), list(ids), list([...ids].reverse())];
  let ended = 0;
  while (ended < ids.length) {
    assert.equal(open.length, Math.min(ids.length, ended + 3), "three reads are open at a time");
    const next = open[ended];
    next?.answer([next.id]);
    ended += 1;
    await new Promise((resolve) => setImmediate(resolve));
  }
  for (const rows of await Promise.all(callers)) assert.deepEqual([...rows].sort(), [...ids].sort());
});

test("an id without a list does not make the caller wait for a slow id that has one", async () => {
  const { list, open } = controlledReads(1);
  const first = list(["known"]);
  open[0]?.answer(["old"]);
  await first;
  const both = list(["known", "added"]);
  assert.deepEqual(open.slice(1).map(({ id }) => id), ["known", "added"]);
  open[2]?.answer(["just added"]);
  assert.deepEqual(await both, ["old", "just added"]);
});

test("a failed read gives its place to the next one", async () => {
  const { list, open } = controlledReads(1, 1);
  const failing = list(["a"]);
  const next = list(["b"]);
  assert.equal(open.length, 1);
  open[0]?.fail(new Error("no connection"));
  await assert.rejects(failing, /no connection/);
  assert.equal(open[1]?.id, "b");
  open[1]?.answer(["b"]);
  assert.deepEqual(await next, ["b"]);
});
