// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { connectionAccountLabels, statedConnectionAccount } from "./approval-words.ts";
import { sourcePresentationName, type SourcePresentationInput, type SourcePresentationName } from "./source-presentation-name.ts";
import { formatConnectionDisplayName, formatConnectorKeyForDisplay } from "./connector-display.ts";
import { REMOVED_SOURCE_NAME } from "./data-source-service-name.ts";
import { isArchivedSource } from "../source/source-status.ts";
import type { ArchivedEntryFacts } from "./archived-entry.ts";

/** What `formatConnectionDisplayName` returns when neither the connection nor its service has a name. */
export const NO_NAME_FALLBACK = "this data source";

/**
 * A saved name that joins the service to its account with a hyphen
 * ("Amazon - family@example.com") reads with the middle dot every joined label
 * uses. Only a join after the service's own name is rewritten; a name a person
 * chose for itself keeps its punctuation.
 */
function joinedSavedName(saved: string, connectorName: string | null | undefined, connectorId: string | null | undefined): string {
  const services = [connectorName?.trim(), connectorId ? formatConnectorKeyForDisplay(connectorId) : null]
    .filter((name): name is string => Boolean(name));
  for (const service of services) {
    if (saved.toLowerCase().startsWith(`${service.toLowerCase()} - `)) {
      const rest = saved.slice(service.length + 3).trim();
      if (rest) return sourcePresentationName({ id: "", serviceId: connectorId ?? "", service: saved.slice(0, service.length), account: rest }).line;
    }
    if (saved.toLowerCase().startsWith(`${service.toLowerCase()} · `)) {
      const rest = saved.slice(service.length + 3).trim();
      if (rest) return sourcePresentationName({ id: "", serviceId: connectorId ?? "", service: saved.slice(0, service.length), account: rest }).line;
    }
  }
  return saved;
}

/**
 * Resolve the name shown for a connection when the saved value may be its connector key.
 * The rule lives in `@pdpp/display` so the console and the vendored Explore assembler share it.
 * A disambiguator is appended only where two names would otherwise read the same,
 * so a three-part name appears only when both parts are needed to tell two apart.
 */
export function connectionDisplayName(
  connectionName: string | null | undefined,
  connectorName: string | null | undefined,
  connectorId: string | null | undefined,
  disambiguator?: string | null
): string {
  const base = joinedSavedName(formatConnectionDisplayName(connectionName, connectorName, connectorId), connectorName, connectorId);
  return sourcePresentationName({ id: "", serviceId: connectorId ?? "", service: base, account: disambiguator }).line;
}
export interface ConnectionNameRow {
  /** An archived entry's surviving facts; its `name_detail` tells it apart where its name stands alone. */
  archive?: ArchivedEntryFacts | null | undefined;
  connection_id: string;
  connection_account_identity?: string | null;
  connection_account_label?: string;
  connection_added_at?: string | null;
  connector_display_name?: string | null;
  connector_id: string;
  display_name?: string | null | undefined;
  /** `"archived"`: records saved from a data source that was removed, named by {@link archivedEntryName}. */
  source_visibility?: string | null | undefined;
}

/** Legacy summary consumers append a caption only when the name needs clarification. */
export function connectionNameDisambiguators(rows: readonly ConnectionNameRow[]): Map<string, string> {
  const labels = sourceAccountLabels(rows);
  const duplicates = new Map<string, ConnectionNameRow[]>();
  for (const row of rows) {
    // An archived entry has its own name (see `sourceConnectionDisplayName`): it never makes a live one need a caption.
    if (isArchivedRow(row)) continue;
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
    archived: isArchivedRow(row),
  })));
  for (const row of rows) {
    if (row.connection_account_label !== undefined) labels.set(row.connection_id, row.connection_account_label);
  }
  return labels;
}

/** One display name for a service and the account label chosen for that connection. */
export function sourceConnectionDisplayName(row: ConnectionNameRow, accountLabel = row.connection_account_label): string {
  const service = connectionDisplayName(null, row.connector_display_name, row.connector_id);
  if (isArchivedRow(row)) return removedSourceName(archivedEntryName(service, accountLabel ?? statedAccountOf(row)), row.archive?.name_detail);
  const saved = connectionDisplayName(row.display_name, row.connector_display_name, row.connector_id);
  if (!accountLabel || saved === accountLabel) return saved;
  // A saved hyphen join is the same joined label, never a name of its own: the
  // one helper makes it, with the middle dot and the shorter account form.
  return sourcePresentationName({ id: row.connection_id, serviceId: row.connector_id, service, account: accountLabel }).line;
}

/** The visible connector inventory contains all available siblings; never add a sibling solely by its name. */
export function connectionPresentationNames(
  rows: readonly ConnectionNameRow[],
  formatDate?: (date: string) => string,
): Map<string, SourcePresentationName> {
  const fallbackLabels = sourceAccountLabels(rows);
  const grouped = new Map<string, SourcePresentationInput[]>();
  const archived = new Map<string, SourcePresentationName>();
  for (const row of rows) {
    const serviceId = row.connector_id;
    const service = formatConnectionDisplayName(null, row.connector_display_name, serviceId);
    const isArchived = isArchivedRow(row);
    const hasDate = !isArchived && formatDate && row.connection_added_at && Number.isFinite(Date.parse(row.connection_added_at));
    const account = row.connection_account_label ?? (statedAccountOf(row) || (hasDate ? "" : fallbackLabels.get(row.connection_id)));
    const input: SourcePresentationInput = {
      id: row.connection_id,
      serviceId,
      service: service === NO_NAME_FALLBACK ? formatConnectorKeyForDisplay(serviceId) : service,
      account,
      connectedAt: row.connection_added_at,
    };
    // An archived entry is never a sibling: it gets no date, and it gives none to a live source of the same service.
    if (isArchived) {
      const account = input.account?.trim() || null;
      archived.set(row.connection_id, {
        line: removedSourceName(archivedEntryName(input.service, account), row.archive?.name_detail),
        title: removedSourceName(input.service),
        under: account,
      });
      continue;
    }
    const group = grouped.get(serviceId) ?? [];
    group.push(input);
    grouped.set(serviceId, group);
  }
  const names = new Map(archived);
  for (const group of grouped.values()) {
    const candidates = group.map(row => ({ id: row.id, name: sourcePresentationName(row, group, formatDate) }));
    const counts = new Map<string, number>();
    for (const { name } of candidates) {
      counts.set(name.line, (counts.get(name.line) ?? 0) + 1);
    }
    for (const { id, name } of candidates) {
      // A shared date or name may match more than one account. Use the existing
      // distinct account label in that case, including its ordinal if needed.
      const distinct = counts.get(name.line) === 1 ? undefined : fallbackLabels.get(id);
      names.set(id, distinct ? { line: `${name.title} · ${distinct}`, title: name.title, under: distinct } : name);
    }
  }
  return names;
}

function isArchivedRow(row: ConnectionNameRow): boolean {
  return isArchivedSource({ source_visibility: row.source_visibility ?? null });
}

function statedAccountOf(row: ConnectionNameRow): string {
  return statedConnectionAccount({
    accountIdentity: row.connection_account_identity,
    displayName: row.display_name,
    id: row.connection_id,
    service: row.connector_id,
    serviceName: row.connector_display_name,
  });
}

/**
 * An archived entry's name where it stands alone (Home, Explore, Activity, an app's page): "<name> (removed)", then the
 * words that tell it apart from another archived entry of the same name, if any: "Steam (removed) · saved until Jun 9".
 */
function removedSourceName(name: string, detail?: string | null): string {
  const removed = name === REMOVED_SOURCE_NAME ? name : `${name} (removed)`;
  return detail ? `${removed} · ${detail}` : removed;
}

/** An archived entry's name inside the Archived group: its service, then its account after "·" when it had one. */
export function archivedEntryName(service: string, account?: string | null): string {
  const name = account?.trim();
  return name ? sourcePresentationName({ id: "", serviceId: "", service, account: name }).line : service;
}
