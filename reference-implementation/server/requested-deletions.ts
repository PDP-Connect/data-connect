// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Carries out the deletions that a completed sync or the owner approved (stores/requested-deletion-store.ts), one
 * record at a time through the ordinary deletion. Each is one transaction that also removes its request, so a stop
 * leaves the rest approved, and the next look goes on with it. A request that is no longer approved is left alone.
 */

import type { SystemScope } from "./person-scope.ts";
import { decodeKey, ingestRecord } from "./records.ts";
import {
  type ApprovedDeletion,
  listApprovedDeletions,
  onDeletionsDecided,
} from "./stores/requested-deletion-store.ts";

const PAGE = 100;
const LOOK_EVERY_MS = 60_000;
/** The decision is told inside its transaction; the look waits until that is committed. */
const LOOK_AFTER_DECISION_MS = 250;

/** One pass over what is approved now. A deletion that fails stays approved for the next pass. Returns how many ran. */
export async function applyApprovedDeletions(
  scope: SystemScope,
  isStopped: () => boolean = () => false
): Promise<number> {
  let applied = 0;
  let after: ApprovedDeletion | null = null;
  while (!isStopped()) {
    // biome-ignore lint/performance/noAwaitInLoops: one page, then the next after it.
    const page: ApprovedDeletion[] = await listApprovedDeletions(scope, after, PAGE);
    for (const deletion of page) {
      if (isStopped()) {
        return applied;
      }
      try {
        // biome-ignore lint/performance/noAwaitInLoops: one at a time, so a sync of the source gets its turn in between.
        const { changed } = await ingestRecord(
          { connector_id: deletion.connectorId, connector_instance_id: deletion.connectorInstanceId },
          { emitted_at: deletion.emittedAt, key: decodeKey(deletion.recordKey), op: "delete", stream: deletion.stream },
          { approvedDeletion: true }
        );
        applied += changed ? 1 : 0;
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        console.warn(
          `[records] an approved deletion was not carried out and will be tried again (code=${String(code ?? "unknown")})`
        );
      }
    }
    after = page.at(-1) ?? null;
    if (page.length < PAGE) {
      return applied;
    }
  }
  return applied;
}

/** Looks at the start, after each decision, and every minute. Returns the function that stops it. */
export function startApplyingDeletions(scope: SystemScope, beginRound?: () => () => void): () => Promise<void> {
  let stopped = false;
  let running: Promise<unknown> | null = null;
  let again = false;
  let soon: ReturnType<typeof setTimeout> | null = null;
  const look = (): void => {
    if (stopped) {
      return;
    }
    if (running) {
      again = true;
      return;
    }
    const done = beginRound?.();
    running = applyApprovedDeletions(scope, () => stopped)
      .catch((err) => console.warn("[records] the look for approved deletions failed", err))
      .finally(() => {
        done?.();
        running = null;
        if (again) {
          again = false;
          look();
        }
      });
  };
  const lookSoon = (): void => {
    if (!(stopped || soon)) {
      soon = setTimeout(() => {
        soon = null;
        look();
      }, LOOK_AFTER_DECISION_MS);
      soon.unref();
    }
  };
  const stopListening = onDeletionsDecided(lookSoon);
  const timer = setInterval(look, LOOK_EVERY_MS);
  timer.unref();
  lookSoon();
  return async () => {
    stopped = true;
    stopListening();
    clearInterval(timer);
    if (soon) {
      clearTimeout(soon);
    }
    await running;
  };
}
