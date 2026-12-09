// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useSyncExternalStore } from "react";

/**
 * An invitation this browser tab sent whose outcome it does not know: the name and the key sent with it. The
 * server returns the same invitation for the same key and name, so while this is kept, pressing again with that
 * name cannot make a second invitation.
 *
 * It lives in session storage, not in the invite box, because the box is not always the same component: for an
 * admin alone it sits under the roster, and once an invitation exists it moves to the page header, which mounts a
 * new box. Closing the box, that move, and a reload all keep it. Where session storage is blocked it lives in
 * memory for this page. One entry per admin, so another admin signing in on this tab never sees it.
 */
export interface InviteAttempt {
  readonly key: string;
  readonly name: string;
}

const PREFIX = "pdpp.people.invite-attempt:";
const memory = new Map<string, string>();
const listeners = new Set<() => void>();
const parsed = new Map<string, { raw: string | null; attempt: InviteAttempt | null }>();

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function rawFor(inviterId: string): string | null {
  const id = PREFIX + inviterId;
  try {
    const store = storage();
    if (store) {
      return store.getItem(id);
    }
  } catch {
    // Storage refused: fall back to this page's memory.
  }
  return memory.get(id) ?? null;
}

function isAttempt(value: unknown): value is InviteAttempt {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as InviteAttempt).key === "string" &&
    typeof (value as InviteAttempt).name === "string"
  );
}

/** The kept attempt for this admin, the same object until it changes (React compares snapshots by identity). */
export function readInviteAttempt(inviterId: string): InviteAttempt | null {
  const raw = rawFor(inviterId);
  const cached = parsed.get(inviterId);
  if (cached && cached.raw === raw) {
    return cached.attempt;
  }
  let value: unknown = null;
  try {
    value = raw === null ? null : JSON.parse(raw);
  } catch {
    // Not ours or damaged: no attempt.
  }
  const attempt = isAttempt(value) ? { key: value.key, name: value.name } : null;
  parsed.set(inviterId, { raw, attempt });
  return attempt;
}

function write(inviterId: string, attempt: InviteAttempt | null) {
  const id = PREFIX + inviterId;
  const raw = attempt ? JSON.stringify({ key: attempt.key, name: attempt.name }) : null;
  if (raw === null) {
    memory.delete(id);
  } else {
    memory.set(id, raw);
  }
  try {
    const store = storage();
    if (raw === null) {
      store?.removeItem(id);
    } else {
      store?.setItem(id, raw);
    }
  } catch {
    // Storage refused: the in-memory copy still serves this page.
  }
  for (const listener of listeners) {
    listener();
  }
}

/** Keep an attempt before its request is sent, so a lost answer, a closed box or a reload cannot lose its key. */
export function keepInviteAttempt(inviterId: string, attempt: InviteAttempt) {
  write(inviterId, attempt);
}

/** Forget the attempt: only once its outcome is known. */
export function settleInviteAttempt(inviterId: string) {
  write(inviterId, null);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The kept attempt, re-rendering when it changes. None during server rendering. */
export function useInviteAttempt(inviterId: string): InviteAttempt | null {
  return useSyncExternalStore(
    subscribe,
    () => readInviteAttempt(inviterId),
    () => null
  );
}
