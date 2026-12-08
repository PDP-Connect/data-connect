// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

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
