// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ConnectorInstanceResolutionError } from "./stores/connector-instance-store.ts";

/**
 * Applies the reference-only write-admission lifecycle rule after a backend
 * has read a connector instance inside its durable write transaction.
 */
export function assertConnectorInstanceWritableStatus(status: string | null, connectorInstanceId: string): void {
  if (status === null) {
    throw new ConnectorInstanceResolutionError(
      "connector_instance_not_found",
      `Connector instance '${connectorInstanceId}' does not exist; it may have been deleted concurrently with this write.`,
      { connectorInstanceId }
    );
  }
  if (status === "revoked") {
    throw new ConnectorInstanceResolutionError(
      "connector_instance_not_writable",
      `Connector instance '${connectorInstanceId}' is revoked; it may have been revoked concurrently with this write.`,
      { connectorInstanceId }
    );
  }
}

const OWNER_WRITE_STATUS = `
  SELECT (p.removed_at IS NOT NULL OR p.paused_at IS NOT NULL) AS disabled
  FROM connector_instances c
  JOIN people p ON p.subject_id = c.owner_subject_id
  WHERE c.connector_instance_id =`;

function assertOwnerMayWrite(row: unknown, connectorInstanceId: string): void {
  if ((row as { disabled?: boolean | number } | undefined)?.disabled) {
    throw new ConnectorInstanceResolutionError(
      "connector_instance_not_writable",
      "Access for this connection's owner has ended.",
      { connectorInstanceId }
    );
  }
}

/** Called inside the same SQLite write transaction as the connection's data mutation. */
export function assertSqliteConnectionOwnerMayWrite(
  db: { prepare: (query: string) => { get: (id: string) => unknown } },
  connectorInstanceId: string
): void {
  const row = db.prepare(`${OWNER_WRITE_STATUS} ?`).get(connectorInstanceId);
  assertOwnerMayWrite(row, connectorInstanceId);
}

/** Locks the owner's row until the data write commits or rolls back. */
export async function assertPostgresConnectionOwnerMayWrite(
  client: { query: (query: string, params: [string]) => Promise<{ rows: readonly unknown[] }> },
  connectorInstanceId: string
): Promise<void> {
  // Lock the owner even while active. Removal updates the same row, so the
  // write commits before that update or sees the new status and rolls back.
  const { rows: [row] } = await client.query(
    `${OWNER_WRITE_STATUS} $1 FOR SHARE OF p`,
    [connectorInstanceId]
  );
  assertOwnerMayWrite(row, connectorInstanceId);
}
