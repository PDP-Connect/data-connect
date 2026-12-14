// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorIconLike } from "./connector-icon.tsx";
import { connectorLetterTile, resolveConnectorIcon, validatedConnectorIcon } from "./resolve-connector-icon.ts";
import { resolveConnectorIconFromManifestPath } from "./resolve-connector-icon-path.ts";
type DisplayMarkSource = "manifest" | "bundled";

interface ManifestIconDeclaration {
  readonly brand?: { readonly icon?: string | null; readonly background_color?: string | null } | null;
  readonly connector_id?: string | null;
  readonly connector_key?: string | null;
  readonly icon?: ConnectorIconLike | null;
}

/** Where a candidate display mark came from, strongest first. */
export interface DisplayMarkLayers {
  /** The mark the manifest itself owns: its inline `icon` or its `brand.icon` file. */
  readonly manifest?: ConnectorIconLike | null;
  /** The mark the server projected on the owner connector template. */
  readonly template?: ConnectorIconLike | null;
  /** The bundled mark for the connector identity (`sanitized-assets.json`). */
  readonly bundled?: ConnectorIconLike | null;
  fallback?: ConnectorIconLike | null;
}

const DISPLAY_MARK_ORDER = ["manifest", "template", "fallback", "bundled"] as const;

/**
 * The one precedence rule for a connector's display mark, first hit wins:
 *   1. `manifest`: a mark the manifest owns;
 *   2. `template`: the server-projected template mark, used when the console
 *      has no manifest mark of its own (the server copy is not normalized);
 *   3. `fallback`: the generated letter for a manifest without its own artwork;
 *   4. `bundled`: the shipped mark for the connector identity;
 *   5. nothing, which renders the deterministic monogram.
 * Every surface reaches a mark through this function, so no two surfaces can
 * order the same layers differently.
 */
export function pickDisplayMark<L extends keyof DisplayMarkLayers>(
  layers: Pick<DisplayMarkLayers, L>
): { icon: ConnectorIconLike | null; layer: L | undefined } {
  // `layers` holds only the keys the caller supplied, so a layer the caller
  // never passes can never be reported as the source.
  const supplied: DisplayMarkLayers = layers;
  for (const layer of DISPLAY_MARK_ORDER) {
    const icon = supplied[layer];
    if (icon) {
      return { icon, layer: layer as L };
    }
  }
  return { icon: null, layer: undefined };
}

/**
 * The one place a connector manifest becomes a display mark: sanitized SVG, a
 * validated backdrop, and where it came from. Every surface renders the result
 * (`ConnectorManifest.icon`) as is, so none of them re-derives a backdrop.
 * Layers are ordered by `pickDisplayMark`; a manifest alone has no template.
 * Marks from the manifest take their backdrop from the mark itself, else from
 * `brand.background_color`. Bundled marks carry their own.
 */
export async function resolveManifestDisplayMark(
  manifest: ManifestIconDeclaration,
  manifestsDir: string | null
): Promise<{ icon: ConnectorIconLike | null; source: DisplayMarkSource | undefined }> {
  const declaredBackground = manifest.brand?.background_color;
  // A manifest that deliberately publishes no artwork supplies a letter, even if a legacy bundled icon exists.
  const ownsArtwork = (manifest.icon?.kind === "inline_svg" && typeof manifest.icon.svg === "string" && manifest.icon.svg.trim() !== "") || Boolean(manifest.brand?.icon);
  if (!ownsArtwork) return { icon: connectorLetterTile(declaredBackground), source: undefined };
  const inline = validatedConnectorIcon(manifest.icon, declaredBackground);
  const fromPath =
    !inline && manifestsDir && manifest.brand?.icon
      ? validatedConnectorIcon(
          await resolveConnectorIconFromManifestPath(manifestsDir, manifest.brand.icon),
          declaredBackground
        )
      : null;
  const owned = inline ?? fromPath;
  const bundled =
    resolveConnectorIcon(manifest.connector_id ?? "") ??
    (manifest.connector_key ? resolveConnectorIcon(manifest.connector_key) : null);
  const { icon, layer } = pickDisplayMark({ bundled, manifest: owned });
  return { icon, source: layer };
}
