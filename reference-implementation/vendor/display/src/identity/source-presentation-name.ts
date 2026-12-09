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
