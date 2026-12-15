// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { personDate, TIME_NOT_AVAILABLE } from "../time/date-words.ts";

export interface SourcePresentationInput {
  id: string;
  serviceId: string;
  service: string;
  account?: string | null | undefined;
  connectedAt?: string | null | undefined;
  hasSibling?: boolean | undefined;
}

export interface SourcePresentationName {
  line: string;
  title: string;
  under: string | null;
  /** A fallback caption, drawn below the service in a list with room. */
  listLabel?: string;
}

/** The parts of a joined account label: "Cedar Studio - scene-account" and its middle-dot form name the same two parts. */
export function accountLabelParts(account: string): string[] {
  return account.split(/\s+(?:·|-)\s+/u).map(part => part.trim()).filter(Boolean);
}

/**
 * The shortest account label that still tells this source apart from its siblings
 * of the same service. Both parts of a joined label ("Cedar Studio · scene-account")
 * appear only when neither part alone tells two apart; otherwise the shorter form.
 * A label with no join is itself.
 */
export function shortestAccountLabel(account: string, siblingAccounts: readonly string[] = []): string {
  const parts = accountLabelParts(account);
  if (parts.length < 2) return account.trim();
  const siblings = siblingAccounts.map(accountLabelParts).filter(other => other.length > 0);
  const distinguishes = (candidate: string, partIndex: number): boolean =>
    !siblings.some(other => other[partIndex]?.toLowerCase() === candidate.toLowerCase()
      && other.join(" · ").toLowerCase() !== parts.join(" · ").toLowerCase());
  // The account itself (the last part) is the shorter form a person reads for;
  // the first part (an organization or workspace) serves when the account repeats.
  const last = parts[parts.length - 1]!;
  if (distinguishes(last, parts.length - 1)) return last;
  const first = parts[0]!;
  if (parts.length === 2 && distinguishes(first, 0)) return first;
  return parts.join(" · ");
}

/** Use an account name first, or an added date when the service name alone is ambiguous. */
export function sourcePresentationName(
  source: SourcePresentationInput,
  siblings: readonly SourcePresentationInput[] = [],
  formatDate: (date: string) => string = date => personDate(date, 0, "en-US", Date.now()),
): SourcePresentationName {
  const title = source.service.trim() || "Data source";
  const stated = source.account?.trim() || null;
  const account = stated
    ? shortestAccountLabel(stated, siblings
      .filter(other => other.id !== source.id && other.serviceId === source.serviceId)
      .map(other => other.account?.trim() ?? "")
      .filter(Boolean))
    : null;
  if (account) return { line: `${title} · ${account}`, title, under: account };
  const hasSibling = source.hasSibling ?? siblings.some(other =>
    other.id !== source.id && other.serviceId === source.serviceId);
  if (!hasSibling) return { line: title, title, under: null };
  const date = source.connectedAt && Number.isFinite(Date.parse(source.connectedAt))
    ? formatDate(source.connectedAt).trim() : "";
  const label = date && date !== TIME_NOT_AVAILABLE ? `added ${date}` : "Unnamed account";
  return { line: `${title}, ${label}`, title, under: label, listLabel: label };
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
