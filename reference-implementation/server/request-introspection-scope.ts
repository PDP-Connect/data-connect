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

interface MemoEntry {
  readonly fetchedAtMs: number;
  readonly info: Promise<ScopedTokenInfo>;
}

const scopeStorage = new AsyncLocalStorage<Map<string, MemoEntry>>();

// spec-core, introspection cache rule: positive results MUST NOT be cached longer than min(token_exp, 60 seconds).
const MAX_POSITIVE_CACHE_MS = 60_000;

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
    return introspectWithinLifetime(token, introspect, nowMs);
  }
  let entry = scope.get(token) as { fetchedAtMs: number; info: Promise<T> } | undefined;
  // A revocation reaches a running assistant request within 60 seconds, as the spec allows; the next request always re-checks.
  if (!entry || isStale(entry.fetchedAtMs, await entry.info, nowMs())) {
    entry = { fetchedAtMs: nowMs(), info: introspectWithinLifetime(token, introspect, nowMs) };
    scope.set(token, entry);
  }
  // Each caller mutates its own copy (`active`, `inactive_reason`).
  return structuredClone(await entry.info);
}

/**
 * An answer that took so long that its lifetime ended on the way is never used (Core §10, delayed responses). The token
 * is asked about once more; if that answer comes too late as well, the token counts as inactive.
 */
async function introspectWithinLifetime<T extends ScopedTokenInfo>(
  token: string,
  introspect: (token: string) => Promise<T>,
  nowMs: () => number
): Promise<T> {
  const ask = async () => {
    const askedAtMs = nowMs();
    const info = await introspect(token);
    return { info, late: info.active === true && isStale(askedAtMs, info, nowMs()) };
  };
  const first = await ask();
  const { info, late } = first.late ? await ask() : first;
  return late ? { ...info, active: false } : info;
}

// `exp` and `cache_expires_at` are seconds, as `createRemoteIntrospector` reads them.
function isStale(fetchedAtMs: number, info: ScopedTokenInfo, nowMs: number): boolean {
  const nowSeconds = nowMs / 1000;
  return (
    nowMs - fetchedAtMs >= MAX_POSITIVE_CACHE_MS ||
    [info.exp, info.cache_expires_at].some((limit) => typeof limit === "number" && limit <= nowSeconds)
  );
}
