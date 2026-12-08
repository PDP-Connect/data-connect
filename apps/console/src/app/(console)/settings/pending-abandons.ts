// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The setup attempts this browser tab gave up on that the host has not yet confirmed. Kept in session storage, so a
// reload retries them; when storage is unavailable the list lives in memory and only a retry on this page can use it.
import type { PendingAbandon, PendingAbandons } from "./setup-attempt.ts";

const KEY = "pdpp.pending-setup-abandons";

const isPending = (value: unknown): value is PendingAbandon =>
  !!value && typeof value === "object" && typeof (value as PendingAbandon).providerId === "string" && typeof (value as PendingAbandon).attemptId === "string";

/** A list kept in `storage` (session storage in the browser), or in memory when storage cannot be used. */
export function pendingAbandons(storage: Pick<Storage, "getItem" | "setItem"> | null): PendingAbandons {
  let memory: PendingAbandon[] = [];
  const read = (): PendingAbandon[] => {
    if (!storage) return memory;
    try {
      const parsed: unknown = JSON.parse(storage.getItem(KEY) ?? "[]");
      return Array.isArray(parsed) ? parsed.filter(isPending) : [];
    } catch {
      return memory;
    }
  };
  const write = (entries: PendingAbandon[]) => {
    memory = entries;
    try {
      storage?.setItem(KEY, JSON.stringify(entries));
    } catch {
      // Storage refused: the in-memory copy still serves this page.
    }
  };
  return {
    list: read,
    add: (entry) => write([...read().filter((item) => item.attemptId !== entry.attemptId), entry]),
    remove: (attemptId) => write(read().filter((item) => item.attemptId !== attemptId)),
  };
}

/** The tab's own list; session storage may throw when the browser blocks it. */
export function browserPendingAbandons(): PendingAbandons {
  try {
    return pendingAbandons(typeof window === "undefined" ? null : window.sessionStorage);
  } catch {
    return pendingAbandons(null);
  }
}
