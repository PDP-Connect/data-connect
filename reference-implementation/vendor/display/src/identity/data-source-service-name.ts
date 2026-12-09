// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

interface ServiceManifestName {
  readonly display_name?: unknown;
  readonly source?: { readonly display?: { readonly name?: unknown } | null } | null;
}

function nameText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The service's own name, without an account name or connector-specific rules. */
export function dataSourceServiceName(manifest: ServiceManifestName | null | undefined, key: string | null | undefined): string {
  const authored = nameText(manifest?.source?.display?.name) || nameText(manifest?.display_name);
  if (authored) return authored;
  const words = nameText(key).split(/[-_]+/u).filter(Boolean).map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase());
  return words.join(" ") || "unknown connector";
}
