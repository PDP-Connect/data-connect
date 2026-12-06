// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

interface SourceAccess {
  readonly in_force: boolean;
  readonly connection_ids?: readonly string[];
  readonly source: { readonly connection_id?: string | null };
  readonly first_issued_at: string;
  readonly last_read_at: string | null;
}

export function sourceAppRecency<T extends { readonly sourceAccess: readonly SourceAccess[] }>(
  apps: readonly T[],
  connectionId: string,
) {
  return apps.flatMap((app) => {
    const sources = app.sourceAccess.filter(
      (row) => row.in_force && (row.source.connection_id === connectionId || row.connection_ids?.includes(connectionId)),
    );
    if (!sources.length) return [];
    const reads = sources.map((row) => Date.parse(row.last_read_at ?? "")).filter(Number.isFinite);
    return [{
      app,
      lastRead: reads.length ? Math.max(...reads) : Number.NEGATIVE_INFINITY,
      since: sources.map((row) => row.first_issued_at).sort()[0],
    }];
  }).sort((a, b) => {
    if (a.lastRead !== b.lastRead) return b.lastRead - a.lastRead;
    return (b.since ?? "").localeCompare(a.since ?? "");
  });
}
