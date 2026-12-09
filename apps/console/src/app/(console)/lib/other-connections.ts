// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ConnectionNameRow } from "./connection-display-name.ts";
import { listConnectorSummaries, type RefConnectorIdentitySummary } from "./ref-client.ts";
import { readServerData } from "./server-read.ts";

const INVENTORY_PAGE_LIMIT = 100;
/** A service the person has connected more times than this is not named from a partial read. */
const INVENTORY_MAX_PAGES = 5;

/** A connection of one service, in the shape the shared source names read. Only the five name fields cross. */
export function connectionNameRowOf(row: RefConnectorIdentitySummary): ConnectionNameRow {
  return {
    connection_account_label: row.connection_account_label,
    connection_id: row.connector_instance_id || row.connection_id,
    connector_display_name: row.connector_display_name ?? null,
    connector_id: row.connector_id,
    display_name: row.display_name,
  };
}

/**
 * Every other connection the person has of this connection's service, read the way the lists read them: the owner's
 * identity inventory, scoped to this one service, carrying the account label the server worked out over the whole
 * service. How many there are, and what each is called, decide the one name the connection is shown under, so a page and
 * a list name the same connection the same way. Undefined when the inventory could not be read in full: the name then
 * keeps the account the connection was saved with, and the page still loads.
 */
export async function readOtherConnections(
  connection: { connector_id: string },
  own: readonly (string | null | undefined)[],
): Promise<ConnectionNameRow[] | undefined> {
  const rows: RefConnectorIdentitySummary[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < INVENTORY_MAX_PAGES; page++) {
    const read = await readServerData(
      listConnectorSummaries({ connectorId: connection.connector_id, limit: INVENTORY_PAGE_LIMIT, profile: "identity_inventory", ...(cursor ? { cursor } : {}) }),
      () => true,
    );
    if (!read.available) return undefined;
    rows.push(...read.data.data);
    if (!read.data.has_more) {
      return rows
        .filter((row) => row.connector_id === connection.connector_id)
        .filter((row) => !own.includes(row.connector_instance_id) && !own.includes(row.connection_id))
        .map(connectionNameRowOf);
    }
    cursor = read.data.next_cursor ?? undefined;
    if (!cursor) return undefined;
  }
  return undefined;
}
