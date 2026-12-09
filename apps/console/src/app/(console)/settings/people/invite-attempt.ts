// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useSyncExternalStore } from "react";

/**
 * Invitations this browser tab sent whose outcome it does not know: for each, the name and the key sent with it.
 * The server returns the same invitation for the same key and name, so while one is kept, pressing again with
 * that name cannot make a second invitation.
 *
 * They live in session storage, not in the invite box, because the box is not always the same component: for an
 * admin alone it sits under the roster, and once an invitation exists it moves to the page header, which mounts a
 * new box. Closing the box, that move, and a reload all keep them. One list per admin, so another admin signing
 * in on this tab never sees it, and one entry per name, so starting another name does not lose an earlier one.
 *
 * This page's own copy is the one it reads. Session storage is only how the list survives a reload: where it
 * refuses a write (blocked, or full) the page still holds what it wrote, and a stale stored value never wins.
 */
export interface InviteAttempt {
  readonly key: string;
  readonly name: string;
}

const PREFIX = "pdpp.people.invite-attempts:";
const NONE: readonly InviteAttempt[] = Object.freeze([]);
const listeners = new Set<() => void>();
/** This page's copy, per window: a reload is a new window, which starts from what session storage kept. */
const pages = new WeakMap<object, Map<string, readonly InviteAttempt[]>>();

function page(): Map<string, readonly InviteAttempt[]> | null {
  if (typeof window === "undefined") {
    return null;
  }
  let lists = pages.get(window);
  if (!lists) {
    lists = new Map();
    pages.set(window, lists);
  }
  return lists;
}

function storage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function isAttempt(value: unknown): value is InviteAttempt {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as InviteAttempt).key === "string" &&
    typeof (value as InviteAttempt).name === "string"
  );
}

function stored(inviterId: string): readonly InviteAttempt[] {
  let value: unknown = null;
  try {
    const raw = storage()?.getItem(PREFIX + inviterId) ?? null;
    value = raw === null ? null : JSON.parse(raw);
  } catch {
    // Unreadable, not ours or damaged: none kept.
  }
  if (!Array.isArray(value)) {
    return NONE;
  }
  const attempts = value.filter(isAttempt).map(({ key, name }) => ({ key, name }));
  return attempts.length ? attempts : NONE;
}

/**
 * The attempts this admin has no answer for, oldest first, as the same array until they change (React compares
 * snapshots by identity).
 */
export function readInviteAttempts(inviterId: string): readonly InviteAttempt[] {
  const lists = page();
  if (!lists) {
    return NONE;
  }
  let attempts = lists.get(inviterId);
  if (!attempts) {
    attempts = stored(inviterId);
    lists.set(inviterId, attempts);
  }
  return attempts;
}

function write(inviterId: string, attempts: readonly InviteAttempt[]) {
  page()?.set(inviterId, attempts.length ? attempts : NONE);
  try {
    if (attempts.length) {
      storage()?.setItem(PREFIX + inviterId, JSON.stringify(attempts));
    } else {
      storage()?.removeItem(PREFIX + inviterId);
    }
  } catch {
    // Storage refused: this page's copy still holds it; only a reload would lose it.
  }
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Keep an attempt before its request is sent, so a lost answer, a closed box or a reload cannot lose its key.
 * It replaces an earlier attempt with the same name and becomes the latest.
 */
export function keepInviteAttempt(inviterId: string, attempt: InviteAttempt) {
  const others = readInviteAttempts(inviterId).filter((kept) => kept.name !== attempt.name);
  write(inviterId, [...others, { key: attempt.key, name: attempt.name }]);
}

/** Forget the attempt sent with this key, once its outcome is known. Other attempts stay. */
export function settleInviteAttempt(inviterId: string, key: string) {
  const attempts = readInviteAttempts(inviterId);
  if (attempts.some((kept) => kept.key === key)) {
    write(
      inviterId,
      attempts.filter((kept) => kept.key !== key)
    );
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The kept attempts, re-rendering when they change. None during server rendering. */
export function useInviteAttempts(inviterId: string): readonly InviteAttempt[] {
  return useSyncExternalStore(
    subscribe,
    () => readInviteAttempts(inviterId),
    () => NONE
  );
}
