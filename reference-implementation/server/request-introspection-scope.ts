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
  if (!pending) {
    pending = introspect(token);
    scope.set(token, pending);
  }
  // Each caller mutates its own copy (`active`, `inactive_reason`).
  const info = structuredClone(await pending);
  if (info.active && typeof info.exp === "number" && info.exp <= nowMs() / 1000) {
    info.active = false;
    info.inactive_reason = "grant_expired";
  }
  return info;
}
