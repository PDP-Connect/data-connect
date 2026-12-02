// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { accountDistinction, formatConnectionDisplayName } from "@pdpp/display";

/** What `formatConnectionDisplayName` returns when neither the connection nor its service has a name. */
export const NO_NAME_FALLBACK = "this data source";

/**
 * Resolve the name shown for a connection when the saved value may be its connector key.
 * The rule lives in `@pdpp/display` so the console and the vendored Explore assembler share it.
 */
export function connectionDisplayName(
  connectionName: string | null | undefined,
  connectorName: string | null | undefined,
  connectorId: string | null | undefined,
  disambiguator?: string | null
): string {
  const base = formatConnectionDisplayName(connectionName, connectorName, connectorId);
  return disambiguator ? `${base} · ${disambiguator}` : base;
}
export interface ConnectionNameRow {
  connection_id: string;
  connection_account_identity?: string | null;
  connection_added_at?: string | null;
  connector_display_name?: string | null;
  connector_id: string;
  display_name: string | null;
}

/** Equal labels for one service share the same inventory ordering. */
export function connectionNameDisambiguators(rows: readonly ConnectionNameRow[]): Map<string, string> {
  const groups = new Map<string, ConnectionNameRow[]>();
  for (const row of rows) {
    const name = connectionDisplayName(row.display_name, row.connector_display_name, row.connector_id);
    const key = JSON.stringify([row.connector_id, name.toLowerCase().replace(/\s+/gu, " ")]);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }

  const result = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const labels = group.map((row, index) => accountDistinction({
      accountIdentity: row.connection_account_identity,
      addedAt: row.connection_added_at,
    }, `account ${index + 1}`));
    group.forEach((row, index) => {
      const label = labels[index]!;
      result.set(row.connection_id, labels.indexOf(label) === labels.lastIndexOf(label) ? label : `${label} · account ${index + 1}`);
    });
  }
  return result;
}
