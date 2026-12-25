// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { storedConnectorManifestRevision } from "./connector-manifest-write-fence.ts";

export {
  listConnectorDefinitionFacts,
  listConnectorDefinitionRemovals,
  lockConnectionsOfConnector,
  lockConnectorDefinitionOwnership,
  lockConnectorForDefinitionChange,
  markShippedConnectorDefinitionIfEqual,
  recordDefinitionOriginPostgres,
  recordDefinitionOriginSqlite,
  removeConnectorDefinition,
} from "./stores/connector-definition-persistence.ts";

export type ConnectorDefinitionOrigin = "shipped" | "added_on_server" | "unknown";
export type ConnectorDefinitionFacts = {
  origin: ConnectorDefinitionOrigin;
  manifestRevision: string | null;
  removal?: { state: "available" | "in_use"; revision: string };
};
export type DefinitionRemovalRange = { readonly from: string | null; readonly before: string | null };
export interface DefinitionRemovalActivity {
  readonly id: string;
  readonly actor_name: string;
  readonly display_name: string;
  readonly occurred_at: string;
}
export type RemoveConnectorDefinitionResult =
  | { readonly kind: "removed"; readonly connectorId: string; readonly displayName: string }
  | { readonly kind: "not_found" | "included" | "in_use" | "not_admin" | "changed" };
type DefinitionRow = { connector_id: string; manifest: unknown };

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function parsedManifest(value: unknown): Record<string, unknown> | null {
  try { return object(typeof value === "string" ? JSON.parse(value) : value); }
  catch { return null; }
}

/** A metadata/list race must not arm a form under a different displayed manifest. */
export function connectorDefinitionFactsForManifest(facts: ConnectorDefinitionFacts | undefined, manifest: unknown) {
  const parsed = parsedManifest(manifest);
  return parsed && facts?.manifestRevision === storedConnectorManifestRevision(parsed) ? facts : undefined;
}

export function manifestProviderIdentityGroup(value: unknown): string | null {
  const auth = object(object(parsedManifest(value)?.capabilities)?.auth);
  const group = auth?.provider_identity_group;
  return typeof group === "string" ? group.trim() || null : null;
}

/** Unknown or shared ownership is never a reason to remove settings. */
export function exclusiveProviderDefinition(rows: readonly DefinitionRow[], group: string): string | null {
  const uses = rows.filter((row) => {
    const manifest = parsedManifest(row.manifest);
    // An unreadable row might use any group, so it prevents an exclusive claim.
    return !manifest || (manifestProviderIdentityGroup(manifest) ?? row.connector_id) === group;
  });
  const first = uses[0];
  return first && uses.length === 1 && manifestProviderIdentityGroup(first.manifest) === group ? first.connector_id : null;
}

export type DefinitionRemovalPage = { data: DefinitionRemovalActivity[]; truncated: boolean };
