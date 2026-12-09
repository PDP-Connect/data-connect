// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { connectionAccountLabels, connectionAddedDate, statedConnectionAccount } from "./approval-words.ts";
import { SERVICE_ACCOUNT_SEPARATOR, sourcePresentationName, type SourcePresentationInput, type SourcePresentationName } from "./source-presentation-name.ts";
import { formatConnectionDisplayName, formatConnectorKeyForDisplay } from "./connector-display.ts";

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
  return sourcePresentationName({ id: "", serviceId: connectorId ?? "", service: base, account: disambiguator }).line;
}
export interface ConnectionNameRow {
  connection_id: string;
  connection_account_identity?: string | null;
  connection_account_label?: string;
  connection_added_at?: string | null;
  connector_display_name?: string | null;
  connector_id: string;
  display_name?: string | null | undefined;
}

/** Legacy summary consumers append a caption only when the name needs clarification. */
export function connectionNameDisambiguators(rows: readonly ConnectionNameRow[]): Map<string, string> {
  const labels = sourceAccountLabels(rows);
  const duplicates = new Map<string, ConnectionNameRow[]>();
  for (const row of rows) {
    const name = connectionDisplayName(row.display_name, row.connector_display_name, row.connector_id);
    const key = JSON.stringify([row.connector_id, name.toLowerCase().replace(/\s+/gu, " ")]);
    const group = duplicates.get(key) ?? [];
    group.push(row);
    duplicates.set(key, group);
  }
  const result = new Map<string, string>();
  for (const group of duplicates.values()) {
    if (group.length < 2) continue;
    for (const row of group) {
      const label = labels.get(row.connection_id);
      if (label && label !== row.display_name) result.set(row.connection_id, label);
    }
  }
  return result;
}

export function sourceAccountLabels(rows: readonly ConnectionNameRow[]): Map<string, string> {
  const labels = connectionAccountLabels(rows.map(row => ({
    accountIdentity: row.connection_account_identity,
    addedAt: row.connection_added_at,
    displayName: row.display_name,
    id: row.connection_id,
    service: row.connector_id,
    serviceName: row.connector_display_name,
  })));
  for (const row of rows) {
    if (row.connection_account_label !== undefined) labels.set(row.connection_id, row.connection_account_label);
  }
  return labels;
}

/** One display name for a service and the account label chosen for that connection. */
export function sourceConnectionDisplayName(row: ConnectionNameRow, accountLabel = row.connection_account_label): string {
  const service = connectionDisplayName(null, row.connector_display_name, row.connector_id);
  const saved = connectionDisplayName(row.display_name, row.connector_display_name, row.connector_id);
  return !accountLabel || saved === accountLabel
    ? saved
    : sourcePresentationName({ id: row.connection_id, serviceId: row.connector_id, service, account: accountLabel }).line;
}

function presentationInput(row: ConnectionNameRow): SourcePresentationInput {
  const service = formatConnectionDisplayName(null, row.connector_display_name, row.connector_id);
  return {
    id: row.connection_id,
    serviceId: row.connector_id,
    service: service === NO_NAME_FALLBACK ? formatConnectorKeyForDisplay(row.connector_id) : service,
    account: row.connection_account_label ?? statedConnectionAccount({
      accountIdentity: row.connection_account_identity,
      displayName: row.display_name,
      id: row.connection_id,
      service: row.connector_id,
      serviceName: row.connector_display_name,
    }),
    connectedAt: row.connection_added_at,
  };
}

/** The visible connector inventory contains all available siblings; never add a sibling solely by its name. */
export function connectionPresentationNames(
  rows: readonly ConnectionNameRow[],
  formatDate: (date: string) => string = connectionAddedDate,
): Map<string, SourcePresentationName> {
  const grouped = new Map<string, SourcePresentationInput[]>();
  for (const row of rows) {
    const input = presentationInput(row);
    const group = grouped.get(input.serviceId) ?? [];
    group.push(input);
    grouped.set(input.serviceId, group);
  }
  return new Map([...grouped.values()].flatMap(group => group.map(row =>
    [row.id, sourcePresentationName(row, group, formatDate)] as const)));
}

/**
 * The name one connection is shown under, from every connection the person has of its service.
 * One reading of the same rule as {@link connectionPresentationNames}, for a page that holds one connection
 * and its service's other connections instead of the whole inventory. `others` left out means the page could
 * not read them: the name then keeps the account, as a caller that does not know the count does.
 */
export function connectionPresentationName(
  row: ConnectionNameRow,
  others?: readonly ConnectionNameRow[],
  formatDate: (date: string) => string = connectionAddedDate,
): SourcePresentationName {
  const self = presentationInput(row);
  return sourcePresentationName(self, others?.filter(other => other.connection_id !== row.connection_id).map(presentationInput), formatDate);
}
