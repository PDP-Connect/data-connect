// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export type ConnectorDefinitionOrigin = "shipped" | "added_on_server" | "unknown";

export interface ConnectorDefinition {
  readonly connectorId: string;
  readonly origin: ConnectorDefinitionOrigin;
  /** Only the server's admin projection may offer removal. */
  readonly removal?: "available" | "in_use";
  readonly revision?: string;
}

export const connectorDefinitionWords = {
  addedOnServer: "Added on this server. Not checked by DataConnect.",
  unknown: "Not checked by DataConnect.",
  changed: "This definition changed. Open this page again to see the current definition.",
  remove: "Remove definition",
  removing: "Removing…",
  removed: "Definition removed.",
  inUse: "A data source uses this. Remove that data source first.",
  unavailable: "This definition couldn’t be removed. Check which definitions are available and try again.",
} as const;

export function isUncheckedDefinition(origin: ConnectorDefinitionOrigin | undefined): boolean {
  return origin === "added_on_server" || origin === "unknown";
}

export function definitionOriginNote(origin: ConnectorDefinitionOrigin | undefined): string | null {
  if (origin === "added_on_server") return connectorDefinitionWords.addedOnServer;
  return origin === "unknown" ? connectorDefinitionWords.unknown : null;
}
