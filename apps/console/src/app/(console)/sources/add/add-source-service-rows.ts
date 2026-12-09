// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { AddSourceRow } from "./add-source-list-model.ts";

interface ServiceWay {
  readonly connectorKey: string;
  readonly displayName: string;
  readonly serviceId?: string | null;
  readonly serviceName?: string | null;
}

export function groupAddSourceWays<T extends ServiceWay>(rows: readonly T[]) {
  const groups = new Map<string, { id: string; name: string; ways: T[] }>();
  for (const row of rows) {
    const id = row.serviceId ? `service:${row.serviceId}` : `connector:${row.connectorKey}`;
    const group = groups.get(id);
    if (group) group.ways.push(row);
    else groups.set(id, { id, name: row.serviceName ?? row.displayName, ways: [row] });
  }
  return [...groups.values()];
}

export function matchingAddSourceWayTitle(row: AddSourceRow, search: string): string | undefined {
  const title = row.way?.title;
  return search && title?.toLowerCase().includes(search) ? title : undefined;
}

/** Label repeated names and ways after the page has decided which rows to show. */
export function extraLabelsForAddSourceRows(
  groups: ReadonlyArray<{ readonly name: string; readonly ways: readonly AddSourceRow[] }>,
  search: string,
): ReadonlyMap<string, string> {
  const rows = groups.flatMap(({ name, ways }) => ways.map((row) => {
    const grouped = ways.length > 1;
    const displayedName = grouped ? name : row.displayName;
    const titles = grouped ? [row.way?.title ?? row.displayName]
      : row.collisionWay ? [row.collisionWay.title]
      : [row.method, matchingAddSourceWayTitle(row, search)];
    const shownWay = JSON.stringify([displayedName.toLowerCase(), [...new Set(titles.flatMap((title) => title ? [title.toLowerCase()] : []))]]);
    return { row, displayedName, shownWay };
  }));
  const wayCounts = new Map<string, number>();
  const catalogCounts = new Map<string, number>();
  for (const { row, shownWay } of rows) {
    wayCounts.set(shownWay, (wayCounts.get(shownWay) ?? 0) + 1);
    if (row.catalogLabel) {
      const label = row.catalogLabel.toLowerCase();
      catalogCounts.set(label, (catalogCounts.get(label) ?? 0) + 1);
    }
  }
  const extras = new Map<string, string>();
  for (const { row, displayedName, shownWay } of rows) {
    if ((wayCounts.get(shownWay) ?? 0) < 2) continue;
    const label = row.catalogLabel;
    extras.set(row.connectorKey,
      label && label.toLowerCase() !== displayedName.toLowerCase() && catalogCounts.get(label.toLowerCase()) === 1
        ? label : row.connectorKey);
  }
  // A catalog label can still equal another row's fallback. Recheck after each
  // replacement, since the connector key may be another row's catalog label.
  for (;;) {
    const finalCounts = new Map<string, number>();
    for (const label of extras.values()) {
      const key = label.toLowerCase();
      finalCounts.set(key, (finalCounts.get(key) ?? 0) + 1);
    }
    let replaced = false;
    for (const [key, label] of extras) {
      if (key !== label && (finalCounts.get(label.toLowerCase()) ?? 0) > 1) {
        extras.set(key, key);
        replaced = true;
      }
    }
    if (!replaced) return extras; // Connector keys are unique in the picker model.
  }
}
