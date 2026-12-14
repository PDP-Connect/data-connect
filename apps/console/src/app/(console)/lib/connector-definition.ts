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
  addedByYou: "You added this data source yourself. DataConnect has not checked it.",
  addedByAdmin: "An admin added this kind of data source to this server. It is not from DataConnect’s own list.",
  unknown: "DataConnect has not checked this data source.",
  changed: "This data source changed. Open this page again to see what it is now.",
  remove: "Remove from this list",
  removing: "Removing…",
  removed: "Removed from this list.",
  inUse: "A data source uses this. Remove that data source first.",
  unavailable: "This data source couldn’t be removed from the list. Check the list, then try again.",
} as const;

export function isUncheckedDefinition(origin: ConnectorDefinitionOrigin | undefined): boolean {
  return origin === "added_on_server" || origin === "unknown";
}

/**
 * What the person is told about a data source nobody at DataConnect checked. The server offers removal only to an admin,
 * so a definition that carries it is being read by an admin; the server does not record which admin added it.
 */
export function definitionOriginNote(definition: Pick<ConnectorDefinition, "origin" | "removal"> | undefined): string | null {
  if (definition?.origin === "added_on_server") return definition.removal ? connectorDefinitionWords.addedByYou : connectorDefinitionWords.addedByAdmin;
  return definition?.origin === "unknown" ? connectorDefinitionWords.unknown : null;
}
