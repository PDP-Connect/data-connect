// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The reads a kind's record total needs: the connection's summary, then the stream's metadata. */
export interface KindTotalReads<Connection> {
  metadata: (connection: Connection) => Promise<object | null>;
  resolve: () => Promise<Connection | null>;
  /** The total the connection's own summary holds for the kind, when it has one. */
  summaryTotal: (connection: Connection) => number | null | undefined;
}

const clean = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : null;

/**
 * How many records one kind of one data source holds. It is read apart from the feed: the page hands
 * the promise down without awaiting it, so a slow read only delays the count, never the rows. A
 * failed read gives null (no count), never an error.
 */
export async function readKindTotal<Connection>(reads: KindTotalReads<Connection>): Promise<number | null> {
  try {
    const connection = await reads.resolve();
    if (!connection) return null;
    const metadata = await reads.metadata(connection);
    return clean((metadata as { record_count?: unknown } | null)?.record_count) ?? clean(reads.summaryTotal(connection));
  } catch {
    return null;
  }
}
