// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { introspectOncePerScope, runInIntrospectionScope } from "../server/request-introspection-scope.ts";

/** Both clocks in step, as on a computer whose time nobody changes. */
const at = (ms: number) => ({ elapsedMs: ms, wallMs: ms });

type Info = { active: boolean; cache_expires_at?: number; exp?: number; inactive_reason?: string };

function countingIntrospector() {
  const calls: string[] = [];
  const introspect = (token: string): Promise<Info> => {
    calls.push(token);
    return Promise.resolve({ active: true });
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

test("a remembered result past its exp or cache_expires_at is introspected again", async () => {
  for (const field of ["exp", "cache_expires_at"] as const) {
    const calls: string[] = [];
    const introspect = (token: string): Promise<Info> => {
      calls.push(token);
      return Promise.resolve(
        calls.length === 1
          ? { [field]: 1000, active: true }
          : { active: false, inactive_reason: "token_expired" }
      );
    };
    let nowMs = 999_000;
    await runInIntrospectionScope(async () => {
      assert.equal((await introspectOncePerScope("a", introspect, () => at(nowMs))).active, true);
      nowMs = 1_000_000;
      const second = await introspectOncePerScope("a", introspect, () => at(nowMs));
      assert.deepEqual(second, { active: false, inactive_reason: "token_expired" });
      // The fresh answer replaced the stale entry, so a third check reuses it.
      await introspectOncePerScope("a", introspect, () => at(nowMs));
    });
    assert.deepEqual(calls, ["a", "a"], field);
  }
});

test("an answer that arrives after its lifetime is never used, inside a scope or outside one", async () => {
  for (const inScope of [true, false]) {
    let nowMs = 1_000_000;
    let calls = 0;
    // The first answer takes 61 seconds; the token was revoked in the meantime.
    const slowThenRevoked = (): Promise<Info> => {
      calls += 1;
      if (calls > 1) return Promise.resolve({ active: false, inactive_reason: "token_revoked" });
      nowMs += 61_000;
      return Promise.resolve({ active: true });
    };
    const ask = (introspect: () => Promise<Info>) => () => introspectOncePerScope("a", introspect, () => at(nowMs));
    const run = (introspect: () => Promise<Info>) => (inScope ? runInIntrospectionScope(ask(introspect)) : ask(introspect)());
    assert.deepEqual(await run(slowThenRevoked), { active: false, inactive_reason: "token_revoked" });
    assert.equal(calls, 2);

    const expiresOnTheWay = (): Promise<Info> => {
      nowMs += 2000;
      return Promise.resolve({ active: true, exp: nowMs / 1000 - 1 });
    };
    assert.equal((await run(expiresOnTheWay)).active, false);
  }
});

test("a remembered result is reused for 59 seconds and introspected again at 60", async () => {
  const { calls, introspect } = countingIntrospector();
  let nowMs = 5_000_000;
  await runInIntrospectionScope(async () => {
    await introspectOncePerScope("a", introspect, () => at(nowMs));
    nowMs += 59_000;
    await introspectOncePerScope("a", introspect, () => at(nowMs));
    assert.deepEqual(calls, ["a"]);
    nowMs += 1000;
    await introspectOncePerScope("a", introspect, () => at(nowMs));
    assert.deepEqual(calls, ["a", "a"]);
    // The replacement is itself fresh for another 59 seconds.
    nowMs += 59_000;
    await introspectOncePerScope("a", introspect, () => at(nowMs));
    assert.deepEqual(calls, ["a", "a"]);
  });
});

test("setting the computer's clock back gives a remembered result no extra time", async () => {
  for (const limit of [{}, { exp: 5030 }, { cache_expires_at: 5030 }]) {
    let calls = 0;
    const introspect = (): Promise<Info> => {
      calls += 1;
      return Promise.resolve({ active: true, ...limit });
    };
    const lifetimeMs = "exp" in limit || "cache_expires_at" in limit ? 30_000 : 60_000;
    let now = { elapsedMs: 0, wallMs: 5_000_000 };
    await runInIntrospectionScope(async () => {
      await introspectOncePerScope("a", introspect, () => now);
      // One hour back, while the real age reaches one millisecond less than the lifetime, then the lifetime.
      now = { elapsedMs: lifetimeMs - 1, wallMs: 1_400_000 };
      await introspectOncePerScope("a", introspect, () => now);
      assert.equal(calls, 1);
      now = { elapsedMs: lifetimeMs, wallMs: 1_400_001 };
      await introspectOncePerScope("a", introspect, () => now);
      assert.equal(calls, 2);
    });
  }
});
