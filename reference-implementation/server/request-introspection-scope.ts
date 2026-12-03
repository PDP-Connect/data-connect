// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// One assistant request, one introspection per token.
//
// The hosted MCP route checks the assistant's token, then replays the same
// bearer against this server's data routes (in process, through
// `app.inject`). Each of those routes would check the token again. Inside a
// scope opened by the MCP route, `introspectOncePerScope` answers the repeat
// checks from the first result. Outside a scope (every ordinary network
// request) it calls straight through, so nothing is shared between requests.
//
// AsyncLocalStorage carries the scope into `app.inject` handlers and hooks but
// not into a separate network request, so the memo cannot leak to other
// callers. The inner requests still carry their real bearer and still run the
// normal auth gate, grant/stream checks and audit events.

import { AsyncLocalStorage } from "node:async_hooks";

interface ScopedTokenInfo {
  active?: boolean;
  exp?: number | null;
  cache_expires_at?: number | null;
  inactive_reason?: string | null;
  [key: string]: unknown;
}

const scopeStorage = new AsyncLocalStorage<Map<string, Promise<ScopedTokenInfo>>>();

/** Run `fn` so every token it introspects, directly or through `app.inject`, is checked at most once. */
export function runInIntrospectionScope<T>(fn: () => T): T {
  return scopeStorage.run(new Map(), fn);
}

export async function introspectOncePerScope<T extends ScopedTokenInfo>(
  token: string,
  introspect: (token: string) => Promise<T>,
  nowMs: () => number = Date.now
): Promise<T> {
  const scope = scopeStorage.getStore();
  if (!scope) {
    return introspect(token);
  }
  let pending = scope.get(token) as Promise<T> | undefined;
  // A token revoked during one assistant request keeps working until that
  // request ends; the next request re-checks.
  if (!pending || isStale(await pending, nowMs())) {
    pending = introspect(token);
    scope.set(token, pending);
  }
  // Each caller mutates its own copy (`active`, `inactive_reason`).
  return structuredClone(await pending);
}

// `exp` and `cache_expires_at` are seconds, as `createRemoteIntrospector` reads them.
function isStale(info: ScopedTokenInfo, nowMs: number): boolean {
  const nowSeconds = nowMs / 1000;
  return [info.exp, info.cache_expires_at].some((limit) => typeof limit === "number" && limit <= nowSeconds);
}
