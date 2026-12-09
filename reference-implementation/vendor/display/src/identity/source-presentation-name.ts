// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface SourcePresentationInput {
  id: string;
  serviceId: string;
  service: string;
  account?: string | null | undefined;
  connectedAt?: string | null | undefined;
}

/** What stands between a service's name and the account in the full name. One place to change it. */
export const SERVICE_ACCOUNT_SEPARATOR = " · ";

/** The one name a source is shown under: page title, breadcrumb, lists, sync pages, Remove, and every sentence about it. */
export interface SourcePresentationName {
  line: string;
}

/**
 * Name a source without manufacturing an account from the device, internal id, or date.
 *
 * A service connected once is the service's name. A service connected more than once is the full name
 * ("Service - account", the separator being SERVICE_ACCOUNT_SEPARATOR), so each connection is told from the others everywhere it is named.
 * `siblings` is every connection the person has, the source itself included or not; leaving it out means
 * the caller does not know the count and already decided whether the account is needed.
 */
export function sourcePresentationName(
  source: SourcePresentationInput,
  siblings?: readonly SourcePresentationInput[],
  formatDate: (date: string) => string = () => "",
): SourcePresentationName {
  const service = source.service.trim() || "Data source";
  const others = siblings?.filter(other => other.id !== source.id && other.serviceId === source.serviceId);
  if (others?.length === 0) return { line: service };
  const account = source.account?.trim() || null;
  const needsDate = !account && Boolean(others?.some(other => !other.account?.trim()));
  const date = needsDate && source.connectedAt && Number.isFinite(Date.parse(source.connectedAt))
    ? formatDate(source.connectedAt).trim() : "";
  const under = account ?? (date ? `added ${date}` : null);
  return { line: under ? `${service}${SERVICE_ACCOUNT_SEPARATOR}${under}` : service };
}

/**
 * Where a name may wrap: after "@", "." and "-". A name is drawn in these pieces with a break
 * opportunity after each, so a long address wraps at its own punctuation before any word is split.
 * The pieces joined are the name itself.
 */
export function sourceNameBreakParts(name: string): string[] {
  return name.match(/[^@.-]*[@.-]|[^@.-]+$/gu) ?? [];
}
