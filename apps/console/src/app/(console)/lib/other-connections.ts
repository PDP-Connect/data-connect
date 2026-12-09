// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ConnectionNameRow } from "./connection-display-name.ts";
import { listConnectionsByConnector, type RefConnection } from "./ref-client.ts";
import { readServerData } from "./server-read.ts";

/** A connection of one service, in the shape the shared source names read. */
export function connectionNameRowOf(connection: RefConnection, connectorDisplayName: string | null | undefined): ConnectionNameRow {
  return {
    connection_added_at: connection.created_at,
    connection_id: connection.connector_instance_id,
    connector_display_name: connectorDisplayName ?? null,
    connector_id: connection.connector_id,
    display_name: connection.display_name,
  };
}

/**
 * Every other connection the person has of this connection's service. How many there are decides the one name the
 * connection is shown under. Undefined when they could not be read: the name then keeps the account the connection
 * was saved with, and the page still loads.
 */
export async function readOtherConnections(
  connection: { connector_id: string; connector_display_name?: string | null | undefined },
  own: readonly (string | null | undefined)[],
): Promise<ConnectionNameRow[] | undefined> {
  const read = await readServerData(listConnectionsByConnector(connection.connector_id), () => true);
  return read.available
    ? read.data
      .filter((other) => !own.includes(other.connector_instance_id))
      .map((other) => connectionNameRowOf(other, connection.connector_display_name))
    : undefined;
}
