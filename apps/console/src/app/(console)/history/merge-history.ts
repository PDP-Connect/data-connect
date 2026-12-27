// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
export interface HistoryItem<T> { key: string; order: string; content: T }
type Join<T> = (older: T, newer: T) => T;
/** By code unit, as the server's cursors compare; a language's own order may differ. */
const before = (a: string, b: string) => Number(a > b) - Number(a < b);
const compare = <T>(a: HistoryItem<T>, b: HistoryItem<T>) => before(b.order, a.order) || before(a.key, b.key);

/** Reconcile a moving head with the older pages already requested by the reader. */
export function mergeHistory<T>(head: readonly HistoryItem<T>[], loaded: readonly HistoryItem<T>[], bridged: readonly HistoryItem<T>[], previousHead: readonly HistoryItem<T>[] = head, retain = false, join?: Join<T>) {
  const keys = new Set(head.map(item => item.key));
  const oldest = [...head].sort(compare).at(-1);
  const carried = new Map<string, HistoryItem<T>>();
  if (retain && oldest) {
    for (const item of [...bridged, ...previousHead]) {
      if (!keys.has(item.key) && compare(item, oldest) > 0) carried.set(item.key, item);
    }
  }
  const items = new Map<string, HistoryItem<T>>();
  // Oldest answer first: a row that left the head was read after the page that also holds it.
  for (const item of [...loaded, ...carried.values(), ...head]) {
    const prior = items.get(item.key);
    items.set(item.key, prior && join ? { ...item, content: join(prior.content, item.content) } : item);
  }
  return { items: [...items.values()].sort(compare), bridged: [...carried.values()] };
}
