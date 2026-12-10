// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { canonicalConnectorKey } from "pdpp-reference-implementation/connection-setup-plan";
import type { AppLastRead, AppReadDay } from "../lib/ref-client.ts";
import { newestRead } from "../lib/newest-read.ts";
import type { AppAccess } from "./app-access.ts";

type SourceAccess = AppAccess["sourceAccess"][number];
type SourceRead = Pick<AppReadDay["sources"][number], "source_id" | "source_kind" | "connection_id" | "last_at"> & Partial<Pick<AppReadDay["sources"][number], "reads" | "records">>;
type AppReading = AppReadDay | AppLastRead;
const serviceKey = (source: SourceAccess) => canonicalConnectorKey(source.source.connector_id ?? source.source.id);
const latest = (values: (string | null | undefined)[], now: number) => newestRead(values, (value) => value, now)?.at ?? null;

export function matchesSource(read: SourceRead, source: SourceAccess, sources: SourceAccess[]): boolean {
  if (read.source_kind && read.source_kind !== source.source.kind) return false;
  const readKey = canonicalConnectorKey(read.source_id);
  const matchesService = (candidate: SourceAccess) =>
    read.source_id === candidate.declaredSourceId || readKey === serviceKey(candidate);
  if (read.connection_id) {
    return source.source.connection_id === read.connection_id || Boolean(source.connection_ids?.includes(read.connection_id)) ||
      (!source.source.connection_id && matchesService(source));
  }
  if (!matchesService(source)) {
    return false;
  }
  // A service-only read cannot identify one of several accounts.
  return !source.source.connection_id || sources.filter(matchesService).length === 1;
}

/** Reading comes only from disclosure history, including reads with no named data source. A read after `now` is not a read (lib/newest-read.ts). */
export function applyAppReading(app: AppAccess, history: AppReading[], now: number = Date.now()): AppAccess {
  const rows = history.filter(row => app.clientIds.includes(row.client_id));
  const sourceReads = rows.flatMap<SourceRead>(row => row.sources);
  return {
    ...app,
    lastRead: latest(rows.map(row => row.last_at), now),
    lastLooked: latest(rows.map(row => "looked_at" in row ? row.looked_at : null), now),
    sourceAccess: app.sourceAccess.map(source => ({
      ...source,
      last_read_at: latest(sourceReads.filter(read => matchesSource(read, source, app.sourceAccess)).map(read => read.last_at), now),
    })),
  };
}
