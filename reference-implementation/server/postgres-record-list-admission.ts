// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createTurns } from "./concurrency.ts";
import { POSTGRES_INTERACTIVE_POOL_MAX } from "./postgres-storage.ts";

const APP_LIST_SLOTS = Math.floor(POSTGRES_INTERACTIVE_POOL_MAX / 2);
const LISTS_PER_APP = Math.max(1, Math.floor(APP_LIST_SLOTS / 2));
const joinSharedQueue = createTurns(APP_LIST_SLOTS);
type Turn = ReturnType<typeof joinSharedQueue>;

interface AppQueue {
  readonly appTurn: Turn;
  readonly sharedTurn: Turn;
  pending: number;
}
const queues = new Map<string | null, AppQueue>();

/** Give each app a share of the list slots. Unnamed personal keys share one queue. */
export async function withPostgresAppRecordListTurn<T>(appId: string | null, read: () => Promise<T>): Promise<T> {
  let queue = queues.get(appId);
  if (!queue) {
    queue = { appTurn: createTurns(LISTS_PER_APP)(), sharedTurn: joinSharedQueue(), pending: 0 };
    queues.set(appId, queue);
  }
  const { appTurn, sharedTurn } = queue;
  queue.pending += 1;
  try {
    return await appTurn(() => sharedTurn(read));
  } finally {
    queue.pending -= 1;
    if (queue.pending === 0) queues.delete(appId);
  }
}
