// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import type { StateOperation } from "./state-changes.ts";
import { applyStateOperations, packStateOperations, StateOperationError, stateDifference } from "./state-changes.ts";

const size = (ops: readonly StateOperation[]) => Buffer.byteLength(JSON.stringify(ops), "utf8");
type State = Record<string, unknown>;

test("only streams present after count, keys ignore order, and whole values stay whole", () => {
  const before = { absent: 9, s: { x: 1, y: [{ a: 1, b: 2 }], n: null }, unchanged: { b: 2, a: 1 } };
  const after = { unchanged: { a: 1, b: 2 }, s: { y: [{ b: 2, a: 1 }], x: 1, n: null } };
  assert.deepEqual(stateDifference(before, after), []);
  const changed = { s: { x: null, y: [2, 1], newField: { a: 1 } } };
  const ops = stateDifference(before, changed);
  assert.deepEqual(ops, [
    { op: "remove", path: "/s/n" },
    { op: "replace", path: "/s/x", value: null },
    { op: "replace", path: "/s/y", value: [2, 1] },
    { op: "add", path: "/s/newField", value: { a: 1 } },
  ]);
  assert.deepEqual(applyStateOperations(before, ops), { ...before, ...changed });
});

test("three-segment pointers escape slash and tilde, allow empty and nested dollar keys, and stop recursion", () => {
  const before = { "a/b": { "~欄": { "": { deep: 1 }, $ok: 1 } } };
  const after = { "a/b": { "~欄": { "": { deep: 2 }, $ok: 2, 雪: null } } };
  const ops = stateDifference(before, after);
  assert.deepEqual(ops, [
    { op: "replace", path: "/a~1b/~0欄/", value: { deep: 2 } },
    { op: "replace", path: "/a~1b/~0欄/$ok", value: 2 },
    { op: "add", path: "/a~1b/~0欄/雪", value: null },
  ]);
  assert.deepEqual(applyStateOperations(before, ops), after);
  assert.deepEqual(applyStateOperations({}, [{ op: "add", path: "/", value: 3 }]), { "": 3 });
});

test("invalid operations refuse atomically and inputs stay unchanged", () => {
  const bad: unknown[] = [
    { op: "move", path: "/s" },
    { op: "replace", path: "/missing", value: 1 },
    { op: "remove", path: "/s/missing" },
    { op: "add", path: "/missing/child", value: 1 },
    { op: "add", path: "/s/array/child", value: 1 },
    { op: "remove", path: "/s/null/child" },
    { op: "add", path: "/s/date/child", value: 1 },
    { op: "add", path: "/s/x/y/z", value: 1 },
    { op: "add", path: "$invalid", value: 1 },
    { op: "add", path: "", value: 1 },
    { op: "add", path: "/$meta", value: 1 },
    { op: "add", path: "/__proto__/x", value: 1 },
    { op: "add", path: "/s/prototype", value: 1 },
    { op: "add", path: "/s/constructor", value: 1 },
    { op: "add", path: "/s/~2", value: 1 },
    { op: "add", path: "/s/~", value: 1 },
    { op: "add", path: 2, value: 1 },
    { op: "add", path: "/s/missing-value" },
    null,
  ];
  const input = { s: { x: 3, array: [0], null: null, date: new Date("2020-01-01Z") } };
  const snapshot = structuredClone(input);
  for (const invalid of bad) {
    assert.throws(
      () => applyStateOperations(input, [{ op: "replace", path: "/s/x", value: 4 }, invalid as StateOperation]),
      StateOperationError
    );
    assert.deepEqual(input, snapshot);
  }
  const added = { a: 1 };
  assert.deepEqual(
    applyStateOperations(input, [
      { op: "add", path: "/new", value: added },
      { op: "replace", path: "/new/a", value: 2 },
    ]).new,
    { a: 2 }
  );
  assert.deepEqual(added, { a: 1 });
});

test("packing preserves order and exact UTF-8 array size, empty and unsplittable cases", () => {
  const ops = [
    { op: "add", path: "/s", value: {} },
    { op: "add", path: "/s/雪", value: "😀" },
    { op: "add", path: "/s/e", value: "é" },
    { op: "remove", path: "/s/e" },
  ] as const satisfies readonly StateOperation[];
  assert.deepEqual(packStateOperations([], 20), []);
  const boundary = size(ops.slice(0, 2));
  const parts = packStateOperations(ops, boundary);
  assert.deepEqual(parts[0], ops.slice(0, 2));
  assert.deepEqual(parts.flat(), ops);
  assert.ok(parts.every((part) => size(part) <= boundary));
  assert.equal(packStateOperations(ops, boundary - 1)[0]?.length, 1);
  const giant: StateOperation = { op: "replace", path: "/s", value: "🌞".repeat(1000) };
  assert.deepEqual(packStateOperations([ops[0], giant, ops[3]], 80), [[ops[0]], [giant], [ops[3]]]);
});

test("oversized object additions split parent before child and stop at depth three", () => {
  const state = { stream: { table: { "a/b": "é".repeat(30), "~": { giant: "😀".repeat(80) } }, other: 2 } };
  const original = stateDifference({}, state);
  const parts = packStateOperations(original, 130);
  const ops = parts.flat();
  assert.deepEqual(ops.slice(0, 2), [
    { op: "add", path: "/stream", value: {} },
    { op: "add", path: "/stream/table", value: {} },
  ]);
  assert.ok(ops.some((op) => op.path === "/stream/table/a~1b"));
  assert.ok(ops.some((op) => op.path === "/stream/table/~0"));
  assert.ok(ops.every((op) => op.path.split("/").length <= 4));
  assert.ok(parts.every((part) => size(part) <= 130 || part.length === 1));
  assert.deepEqual(applyStateOperations({}, ops), state);

  // A field that held no object before splits the same way.
  for (const before of [null, [1], "text"]) {
    const later = packStateOperations(stateDifference({ stream: { table: before, other: 2 } }, state), 130).flat();
    assert.ok(later.length > 2);
    assert.deepEqual(applyStateOperations({ stream: { table: before, other: 2 } }, later), state);
  }
});

test("fixed-seed round trips for varied JSON object states and packed parts", () => {
  let seed = 1987;
  const rng = () => {
    seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return seed;
  };
  const keys = ["", "a", "é", "x/y", "~", "雪"];
  function value(depth: number): unknown {
    const n = rng() % (depth ? 7 : 5);
    if (n === 0) {
      return null;
    }
    if (n === 1) {
      return rng() % 100;
    }
    if (n === 2) {
      return keys[rng() % keys.length];
    }
    if (n === 3) {
      return true;
    }
    if (n === 4) {
      return false;
    }
    if (n === 5) {
      return Array.from({ length: rng() % 3 }, () => value(depth - 1));
    }
    return object(depth - 1);
  }
  function object(depth: number): State {
    const result: State = {};
    for (const key of keys) {
      if (rng() % 3 !== 0) {
        result[key] = value(depth);
      }
    }
    return result;
  }
  for (let i = 0; i < 300; i += 1) {
    const before = object(3),
      after = object(3);
    const snapshot = structuredClone(before);
    const ops = stateDifference(before, after),
      max = 120 + (rng() % 400);
    const parts = packStateOperations(ops, max);
    const actual = parts.reduce((state, part) => applyStateOperations(state, part), before);
    assert.deepEqual(actual, { ...before, ...after });
    assert.deepEqual(before, snapshot);
    assert.ok(parts.every((part) => size(part) <= max || part.length === 1));
  }
});

test("40,000 entries pack within four million bytes and three changed entries emit three operations", () => {
  const table: Record<string, string> = {};
  for (let i = 0; i < 40_000; i += 1) {
    table[`雪${i}`] = "é".repeat(80);
  }
  const after = { stream: { table } };
  const parts = packStateOperations(stateDifference({}, after), 4_000_000);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => size(part) <= 4_000_000));
  assert.deepEqual(
    parts.reduce<State>((state, part) => applyStateOperations(state, part), {}),
    after
  );
  const modified = { stream: { table: { ...table, 雪1: "one", 雪12: "two", 雪39999: "three" } } };
  const ops = stateDifference(after, modified);
  assert.equal(ops.length, 3);
  assert.deepEqual(applyStateOperations(after, ops), modified);
});
