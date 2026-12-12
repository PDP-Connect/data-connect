import { compareNames } from "@pdpp/display/plain-words";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

interface SourceAccess {
  readonly in_force: boolean;
  readonly connection_ids?: readonly string[];
  readonly source: { readonly connection_id?: string | null };
  readonly first_issued_at: string;
  readonly last_read_at: string | null;
}

/**
 * One app's disclosure-history last reads, as the owner API's
 * /_ref/app-history/last-read returns them: per client, per source, with
 * the connection each read is attributable to. A sourceAccess row's
 * last_read_at is merged by canonical source across accounts, so it must
 * never rank apps on one connection's page.
 */
export interface ConnectionRead {
  readonly client_id: string;
  readonly sources: readonly {
    readonly connection_id?: string | null;
    readonly last_at?: string | null;
  }[];
}

interface RankableApp {
  readonly clientIds?: readonly string[];
  readonly hrefId?: string;
  readonly name?: string;
  readonly sourceAccess: readonly SourceAccess[];
}

/**
 * Apps that can read this connection, most recently read first. Only
 * history reads naming this connection count; a read of another account
 * of the same source, or a merged row's last_read_at, never ranks an app
 * here. Without history (lastReads undefined) apps rank by the
 * first_issued_at of their in-force rows for this connection. Ties end
 * deterministically: app name, then hrefId.
 */
export function sourceAppRecency<T extends RankableApp>(
  apps: readonly T[],
  connectionId: string,
  lastReads?: readonly ConnectionRead[],
  now = Date.now(),
) {
  return apps.flatMap((app) => {
    const sources = app.sourceAccess.filter(
      (row) => row.in_force && (row.source.connection_id === connectionId || row.connection_ids?.includes(connectionId)),
    );
    if (!sources.length) return [];
    const clientIds = new Set(app.clientIds ?? []);
    const reads = (lastReads ?? [])
      .filter((row) => clientIds.has(row.client_id))
      .flatMap((row) => row.sources)
      .filter((source) => source.connection_id === connectionId)
      .map((source) => Date.parse(source.last_at ?? ""))
      .filter((at) => Number.isFinite(at) && at <= now);
    return [{
      app,
      lastRead: reads.length ? Math.max(...reads) : Number.NEGATIVE_INFINITY,
      since: sources.map((row) => row.first_issued_at).sort()[0],
    }];
  }).sort((a, b) => {
    if (a.lastRead !== b.lastRead) return b.lastRead - a.lastRead;
    const since = (b.since ?? "").localeCompare(a.since ?? "");
    if (since) return since;
    const name = compareNames(a.app.name ?? "", b.app.name ?? "");
    if (name) return name;
    return (a.app.hrefId ?? "").localeCompare(b.app.hrefId ?? "");
  });
}
