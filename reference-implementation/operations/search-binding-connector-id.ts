// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * The connector an app's search plan and its hits belong to, for one resolved binding.
 *
 * An app approved for a source has no connector key of its own (a source id is not a connector key), so the
 * binding names it: the binding's own `connectorId`, else the binding manifest's `storage_binding.connector_id`,
 * else the manifest's `connector_id`. The words search and the meaning search both call this once per binding and
 * use the single answer for planning (which connection and which records are searched) and for attributing hits.
 * Returns null when the binding names none; callers must then plan nothing.
 */
export function resolveClientBindingConnectorId(binding: {
  connectorId?: string | null;
  manifest: { [key: string]: unknown };
}): string | null {
  const storageBinding = binding.manifest.storage_binding;
  const storageConnectorId =
    storageBinding && typeof storageBinding === "object"
      ? nonEmpty((storageBinding as { connector_id?: unknown }).connector_id)
      : null;
  return nonEmpty(binding.connectorId) ?? storageConnectorId ?? nonEmpty(binding.manifest.connector_id);
}
