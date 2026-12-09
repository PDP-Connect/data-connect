// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface SourcePresentationInput {
  id: string;
  serviceId: string;
  service: string;
  account?: string | null | undefined;
  connectedAt?: string | null | undefined;
}

export interface SourcePresentationName {
  line: string;
  title: string;
  under: string | null;
}

/** Name a source without manufacturing an account from the device, internal id, or date. */
export function sourcePresentationName(
  source: SourcePresentationInput,
  siblings: readonly SourcePresentationInput[] = [],
  formatDate: (date: string) => string = () => "",
): SourcePresentationName {
  const title = source.service.trim() || "Data source";
  const account = source.account?.trim() || null;
  const needsDate = !account && siblings.some(other =>
    other.id !== source.id && other.serviceId === source.serviceId && !other.account?.trim());
  const date = needsDate && source.connectedAt && Number.isFinite(Date.parse(source.connectedAt))
    ? formatDate(source.connectedAt).trim() : "";
  const under = account ?? (date ? `added ${date}` : null);
  return { line: under ? `${title} · ${under}` : title, title, under };
}

export type SourceInventoryLiveness = "live" | "not_live" | "unknown";

/** Only a complete inventory can prove that a live account is alone in its service. */
export function soleLiveConnectionIds<T extends { connection_id: string; connector_id: string }>(
  rows: readonly T[],
  inventoryComplete: boolean,
  livenessOf: (row: T) => SourceInventoryLiveness,
): ReadonlySet<string> {
  if (!inventoryComplete) {
    return new Set();
  }
  const byService = new Map<string, Map<string, SourceInventoryLiveness>>();
  for (const row of rows) {
    const state = livenessOf(row);
    if (state === "not_live") {
      continue;
    }
    const ids = byService.get(row.connector_id) ?? new Map<string, SourceInventoryLiveness>();
    const current = ids.get(row.connection_id);
    ids.set(row.connection_id, current === undefined || current === state ? state : "unknown");
    byService.set(row.connector_id, ids);
  }
  const singletons = new Set<string>();
  for (const ids of byService.values()) {
    if (ids.size !== 1) {
      continue;
    }
    for (const [id, state] of ids) {
      if (state === "live") {
        singletons.add(id);
      }
    }
  }
  return singletons;
}

/**
 * Where a name may wrap: after "@", "." and "-". A name is drawn in these pieces with a break
 * opportunity after each, so a long address wraps at its own punctuation before any word is split.
 * The pieces joined are the name itself.
 */
export function sourceNameBreakParts(name: string): string[] {
  return name.match(/[^@.-]*[@.-]|[^@.-]+$/gu) ?? [];
}
