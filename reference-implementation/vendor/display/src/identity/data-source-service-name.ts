// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

interface ServiceManifestName {
  readonly display_name?: unknown;
  readonly source?: { readonly display?: { readonly name?: unknown } | null } | null;
}

function nameText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function authoredServiceName(manifest: ServiceManifestName | null | undefined): string {
  return nameText(manifest?.source?.display?.name) || nameText(manifest?.display_name);
}

/** What an archived entry is called when its removed data source's own name is not known. */
export const REMOVED_SOURCE_NAME = "Removed data source";

/**
 * An archived entry's name: the service name its manifest gives, else {@link REMOVED_SOURCE_NAME}. Never words made
 * from a key or an id: the entry's saved name is its connector key, and it has no account name.
 */
export function archivedSourceName(manifest: ServiceManifestName | null | undefined): string {
  return authoredServiceName(manifest) || REMOVED_SOURCE_NAME;
}

/** The service's own name, without an account name or connector-specific rules. */
export function dataSourceServiceName(manifest: ServiceManifestName | null | undefined, key: string | null | undefined): string {
  const authored = authoredServiceName(manifest);
  if (authored) return authored;
  const words = nameText(key).split(/[-_]+/u).filter(Boolean).map((word) =>
    word === word.toLowerCase() ? word.charAt(0).toUpperCase() + word.slice(1) : word,
  );
  return words.join(" ") || "unknown connector";
}
