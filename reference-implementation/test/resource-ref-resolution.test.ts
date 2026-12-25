// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  buildResourceRefScope, collectResourceRefs, isStoredResourceRef, resolveResourceRefs,
  type RefTargetRule, type ResourceRefScope,
} from "../server/resource-ref-resolution.ts";

const ref = { source_id: "https://sources.example/test", stream: "notes", record_id: "one" };
const row = (data: unknown, handle: string | null = "display-handle") => ({ data, handle, storedInstanceId: "fixture-instance" });
const rule: RefTargetRule = { resources: null, keyReadable: true, accepts: () => true };
const scope = (target: RefTargetRule | null = rule): ResourceRefScope =>
  ({ sourceId: ref.source_id, targetFor: () => target });
const hidden = { source_id: ref.source_id, stream: ref.stream, redacted: true };

test("only an exact three-member stored reference is recognized", () => {
  assert.equal(isStoredResourceRef(ref), true);
  assert.equal(isStoredResourceRef({ ...ref, note: "ordinary field" }), false);
  assert.equal(isStoredResourceRef({ ...ref, record_id: "" }), false);
  assert.equal(isStoredResourceRef([ref]), false);
  assert.deepEqual(collectResourceRefs({ a: [ref, { ...ref, note: "ordinary" }] }), [ref]);
});

test("same authorized fixture target resolves without mutating input", async () => {
  const data = { items: [{ nested: ref }], untouched: { ...ref, note: "ordinary" } };
  const before = structuredClone(data);
  const output = await resolveResourceRefs([row(data)], scope(), async () => new Map([["one", { content: "fixture" }]]));
  assert.deepEqual(output, [{ items: [{ nested: { ...ref, instance_id: "display-handle" } }], untouched: data.untouched }]);
  const forApp = await resolveResourceRefs([row(data)], { ...scope(), redactMisshapen: true }, async () => new Map());
  assert.deepEqual(forApp, [{ items: [{ nested: hidden }], untouched: hidden }]);
  // A record whose own fields have these names is not a reference.
  const record = { ...ref, id: "r" };
  assert.deepEqual(await resolveResourceRefs([row(record)], { ...scope(), redactMisshapen: true }, async () => new Map()), [record]);
  assert.deepEqual(data, before);
});

test("absent fixture target returns the exact redacted shape", async () => {
  const output = await resolveResourceRefs([row({ link: ref })], scope(), async () => new Map());
  assert.deepEqual(output, [{ link: hidden }]);
});

test("unqualified or unavailable references are redacted without fetching unqualified targets", async () => {
  for (const [data, selected, handle] of [
    [ref, null, "display-handle"],
    [ref, { ...rule, keyReadable: false }, "display-handle"],
    [ref, { ...rule, resources: [] }, "display-handle"],
    [ref, rule, null],
  ] as const) {
    const result = await resolveResourceRefs([row(data, handle)], scope(selected), async () => {
      assert.fail("no unqualified target lookup");
    });
    assert.deepEqual(result, [hidden]);
  }
  const foreign = { ...ref, source_id: "https://sources.example/other" };
  const result = await resolveResourceRefs([row(foreign)], scope(), async () => assert.fail("no cross-source lookup"));
  assert.deepEqual(result, [{ source_id: foreign.source_id, stream: foreign.stream, redacted: true }]);
  const filtered = await resolveResourceRefs([row(ref)], scope({ ...rule, accepts: () => false }), async () => new Map([["one", {}]]));
  assert.deepEqual(filtered, [hidden]);
});

test("duplicate positive references share one lookup and no-reference row retains identity", async () => {
  const data = Array.from({ length: 100 }, () => ({ ...ref }));
  const untouched = { ordinary: true };
  let calls = 0;
  const result = await resolveResourceRefs([row(data), row(untouched)], scope(), async (instance, stream, keys) => {
    calls++;
    assert.deepEqual([instance, stream, keys], ["fixture-instance", "notes", ["one"]]);
    return new Map([["one", {}]]);
  });
  assert.equal(calls, 1);
  assert.equal(result[1], untouched);
  assert.deepEqual(result[0], data.map(value => ({ ...value, instance_id: "display-handle" })));
});

test("deep JSON references are traversed and copied iteratively", async () => {
  let data: unknown = ref;
  for (let i = 0; i < 10000; i++) data = { inner: data };
  assert.equal(collectResourceRefs(data).length, 1);
  const [root] = await resolveResourceRefs([row(data)], scope(), async () => new Map());
  let value = root;
  for (let i = 0; i < 10000; i++) value = (value as { inner: unknown }).inner;
  assert.deepEqual(value, hidden);
});

test("a 50-row page looks up each authorized stream and instance once", async () => {
  const other = { ...ref, stream: "other" };
  const source = buildResourceRefScope(ref.source_id, [
    { stream: "notes", storedInstanceId: "fixture-instance", rule },
    { stream: "other", storedInstanceId: "fixture-instance", rule },
    { stream: "notes", storedInstanceId: "second-instance", rule },
  ]);
  const rows = Array.from({ length: 50 }, (_, index) =>
    index < 25
      ? row({ link: index % 2 ? ref : other })
      : { data: { link: ref }, storedInstanceId: "second-instance", handle: "second-handle" });
  const calls: string[] = [];
  const result = await resolveResourceRefs(rows, source, async (instance, stream, keys) => {
    calls.push(instance + "/" + stream);
    assert.deepEqual(keys, ["one"]);
    return new Map([["one", {}]]);
  });
  assert.deepEqual(calls.sort(), ["fixture-instance/notes", "fixture-instance/other", "second-instance/notes"]);
  assert.deepEqual(result[0], { link: { ...other, instance_id: "display-handle" } });
  assert.deepEqual(result[49], { link: { ...ref, instance_id: "second-handle" } });
});

test("strict scope rejects unknown and duplicate bindings without lookup", async () => {
  const source = buildResourceRefScope(ref.source_id, [
    { stream: "notes", storedInstanceId: "fixture-instance", rule },
    { stream: "notes", storedInstanceId: "fixture-instance", rule },
  ]);
  const result = await resolveResourceRefs(
    [row(ref), { data: ref, storedInstanceId: "other-instance", handle: "other-handle" }, row({ ordinary: true })],
    source, async () => assert.fail("unqualified target looked up")
  );
  assert.deepEqual(result, [hidden, hidden, { ordinary: true }]);
});
