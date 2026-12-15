// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Which copy of the connector catalog the page is built from, and the marker a preview build carries. Pure, so the build, the Worker and the
// tests read them the same way. The public site is built from the published catalog (public/catalog.json). The password-gated preview is built
// with SITE_PINNED_CATALOG=1 from pinned/catalog.json, the catalog as a pending change in the connectors repository will make it (scripts/pin-catalog.ts).

export const PINNED_SETTING = "SITE_PINNED_CATALOG";

/** A pinned build only when the setting is exactly "1": unset, empty, "0", "true" and anything else is an ordinary build. */
export const isPinnedBuild = (setting: string | undefined): boolean => setting === "1";

/** The one place that decides which copy is "the built catalog": the published one unless the setting is exactly on. */
export const pickBuiltCatalog = <Published, Pinned>(setting: string | undefined, published: Published, pinned: Pinned): Published | Pinned => (isPinnedBuild(setting) ? pinned : published);

/** The file only a pinned build writes into its export (scripts/mark-pinned-build.ts); the Worker refuses to serve a build that has it unless the password gate is on or SITE_GATE is "open-preview". */
export const PREVIEW_MARKER_PATH = "/preview-build.json";
export const PREVIEW_MARKER_KIND = "dataconnect-pinned-preview";

/** What the Worker says, to every address, when it holds a pinned build and the gate is neither the password gate nor "open-preview". */
export const PREVIEW_REFUSAL = 'This build can be served only behind the password gate, or when SITE_GATE is "open-preview".';

/** The marker's text for a pinned build, naming the pinned catalog's commit. */
export const previewMarker = (commit: string): string => `${JSON.stringify({ catalog_commit: commit, kind: PREVIEW_MARKER_KIND }, null, 2)}\n`;

/** Whether a response body is the marker: JSON whose kind is exactly ours. Anything else, an HTML page included, is not. */
export function isPreviewMarker(text: string): boolean {
  try {
    return (JSON.parse(text) as { kind?: unknown } | null)?.kind === PREVIEW_MARKER_KIND;
  } catch {
    return false;
  }
}
