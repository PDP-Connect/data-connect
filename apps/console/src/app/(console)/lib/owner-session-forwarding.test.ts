// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test from "node:test";
import { OWNER_AUTH_COOKIE_NAME } from "pdpp-reference-implementation/owner-session-constants";

test("forwarding builds each request from its own session placeholder without modifying shared options", async t => {
  const callers = new AsyncLocalStorage<string | null>();
  t.mock.module("server-only", { namedExports: {} });
  t.mock.module("next/headers", {
    namedExports: {
      async cookies() {
        // Interleave both calls before consulting their isolated request contexts.
        await Promise.resolve();
        return {
          get(name: string) {
            const value = name === OWNER_AUTH_COOKIE_NAME ? callers.getStore() : "must-not-forward";
            return value == null ? undefined : { name, value };
          },
        };
      },
      headers: async () => new Headers(),
    },
  });
  t.mock.module("next/navigation", {
    namedExports: {
      redirect(): never { throw new Error("the header helper must not redirect"); },
      unstable_rethrow(): never { throw new Error("the header helper must not need an exception fallback"); },
    },
  });

  const { withOwnerSessionCookie } = await import("./owner-token.ts");
  const initial = {
    headers: new Headers({ accept: "application/json", cookie: "display=compact" }),
    method: "GET",
  };
  const capture = (options: RequestInit) => ({
    accept: new Headers(options.headers).get("accept"),
    cookie: new Headers(options.headers).get("cookie"),
    method: options.method,
  });
  const observe = (placeholder: string | null) => callers.run(placeholder, async () => {
    // No request is sent. Inspect the exact options returned by the real helper.
    return capture(await withOwnerSessionCookie(initial));
  });

  const [first, second, absent] = await Promise.all([
    observe("fixture-alpha"),
    observe("fixture-beta"),
    observe(null),
  ]);
  assert.deepEqual(first, {
    accept: "application/json", cookie: `display=compact; ${OWNER_AUTH_COOKIE_NAME}=fixture-alpha`, method: "GET",
  });
  assert.deepEqual(second, {
    accept: "application/json", cookie: `display=compact; ${OWNER_AUTH_COOKIE_NAME}=fixture-beta`, method: "GET",
  });
  assert.deepEqual(absent, { accept: "application/json", cookie: "display=compact", method: "GET" });
  assert.equal(initial.headers.get("cookie"), "display=compact");
});
