// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";

/**
 * Remembers what one press of Allow came to, so a second press of the same Allow gets the same answer.
 *
 * Why it exists: before a page's scripts load, nothing greys Allow, and on a slow link the person sees no answer, so
 * they press again. The browser sends both posts and drops the first one's redirect when the second starts. The
 * first post is the one that approved and minted the app's code, so without a memory the second finds the request
 * already answered and the app never gets its code.
 *
 * What it remembers is only what the first press did, for the same person (the key names the owner session), the
 * same request and the same ticks. A different choice, another person, another request or a press after "Don't
 * allow" has another key (or none) and is decided on its own. A second press that arrives while the first is still
 * being answered waits for that answer instead of racing it. Only a success is kept, and only for a short time: a
 * refusal is forgotten as soon as it has been given, so the person can fix the page and press again.
 *
 * Held in this process's memory, bounded in size and age. The answer holds the app's one-time code, and the
 * authorization server keeps its own record of whether that code was used. Nothing is written to disk.
 */
export interface ReplayMemo<T> {
  /** Runs `work` once per key at a time; a later call with the same key shares its answer while it is fresh. */
  run: (key: string, work: () => Promise<T>, keep: (answer: T) => boolean) => Promise<T>;
}

interface Entry<T> {
  readonly answer: Promise<T>;
  readonly startedAt: number;
}

export function createReplayMemo<T>({ max, now = Date.now, ttlMs }: { max: number; now?: () => number; ttlMs: number }): ReplayMemo<T> {
  const entries = new Map<string, Entry<T>>();
  return {
    run(key, work, keep) {
      const found = entries.get(key);
      if (found && now() - found.startedAt < ttlMs) return found.answer;
      entries.delete(key);
      const entry: Entry<T> = { answer: work(), startedAt: now() };
      entries.set(key, entry);
      // Oldest first: a Map iterates in insertion order.
      while (entries.size > max) entries.delete(entries.keys().next().value as string);
      const forget = () => { if (entries.get(key) === entry) entries.delete(key); };
      entry.answer.then(answer => { if (!keep(answer)) forget(); }, forget);
      return entry.answer;
    },
  };
}

/**
 * The key of one Allow: who pressed it, for which request, with which ticks. Hashed, so the session and the app's
 * request never sit in the map as text.
 */
export function pressKey(session: string | null, challenge: string, ticks: readonly (readonly [string, string])[]): string {
  const hash = createHash("sha256");
  for (const part of [session ?? "", challenge, ...ticks.map(([name, value]) => JSON.stringify([name, value])).sort()]) {
    hash.update(`${part.length}:${part}`);
  }
  return hash.digest("base64url");
}

/** What a form sent, as name and value pairs. Next's own fields, which only address the action, are left out. */
export function formTicks(formData: FormData): [string, string][] {
  return [...formData.entries()].flatMap(([name, value]): [string, string][] => (typeof value === "string" && !name.startsWith("$ACTION") ? [[name, value]] : []));
}
