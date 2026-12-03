// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { introspectOncePerScope, runInIntrospectionScope } from "../server/request-introspection-scope.ts";

type Info = { active: boolean; exp?: number; inactive_reason?: string };

function countingIntrospector(exp?: number) {
  const calls: string[] = [];
  const introspect = (token: string): Promise<Info> => {
    calls.push(token);
    return Promise.resolve({ active: true, ...(exp === undefined ? {} : { exp }) });
  };
  return { calls, introspect };
}

test("outside a scope every check goes to the introspector", async () => {
  const { calls, introspect } = countingIntrospector();
  await introspectOncePerScope("t", introspect);
  await introspectOncePerScope("t", introspect);
  assert.deepEqual(calls, ["t", "t"]);
});

test("inside a scope each token is introspected once, including for concurrent callers", async () => {
  const { calls, introspect } = countingIntrospector();
  await runInIntrospectionScope(async () => {
    await Promise.all([introspectOncePerScope("a", introspect), introspectOncePerScope("a", introspect)]);
    await introspectOncePerScope("a", introspect);
    await introspectOncePerScope("b", introspect);
  });
  assert.deepEqual(calls, ["a", "b"]);
});

test("a scope ends with its request", async () => {
  const { calls, introspect } = countingIntrospector();
  await runInIntrospectionScope(() => introspectOncePerScope("a", introspect));
  await runInIntrospectionScope(() => introspectOncePerScope("a", introspect));
  assert.deepEqual(calls, ["a", "a"]);
});

test("each caller gets its own copy of the result", async () => {
  const { introspect } = countingIntrospector();
  await runInIntrospectionScope(async () => {
    const first = await introspectOncePerScope("a", introspect);
    first.active = false;
    first.inactive_reason = "context.rights_missing";
    const second = await introspectOncePerScope("a", introspect);
    assert.deepEqual(second, { active: true });
  });
});

test("a remembered result that has since expired is refused", async () => {
  const { calls, introspect } = countingIntrospector(1000);
  let nowMs = 999_000;
  await runInIntrospectionScope(async () => {
    assert.equal((await introspectOncePerScope("a", introspect, () => nowMs)).active, true);
    nowMs = 1_000_000;
    const expired = await introspectOncePerScope("a", introspect, () => nowMs);
    assert.equal(expired.active, false);
    assert.equal(expired.inactive_reason, "grant_expired");
  });
  assert.deepEqual(calls, ["a"]);
});
