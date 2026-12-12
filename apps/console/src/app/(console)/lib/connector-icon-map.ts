// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorIconLike } from "@pdpp/brand-react";
import { connectorLookupKey } from "./connector-install-presentation.ts";
import {
  bundledIconIdentities,
  LETTER_TILE_KIND,
  indexConnectorIcon,
  resolveConnectorIcon,
  validatedConnectorIcon,
} from "./resolve-connector-icon.ts";
import { type DisplayMarkLayers, pickDisplayMark } from "./resolve-manifest-display-mark.ts";
import type { ConnectorManifest, OwnerConnectorTemplate } from "./rs-client.ts";

/** Icons indexed by the exact server-projected connector identity. */
export type ConnectorIconMap = Readonly<Record<string, ConnectorIconLike | null | undefined>>;

function layerForSource(
  layers: Record<keyof DisplayMarkLayers, Map<string, ConnectorIconLike>>,
  source: ConnectorManifest["resolvedIconSource"],
  icon: ConnectorIconLike | null | undefined
): Map<string, ConnectorIconLike> {
  if (source === "bundled") return layers.bundled;
  return source === undefined && icon?.kind === LETTER_TILE_KIND ? layers.fallback : layers.manifest;
}

/**
 * A display projection; it never adds or changes a connector manifest. Each
 * source of marks fills one layer, and `pickDisplayMark` (the same function
 * `resolveManifestDisplayMark` uses) chooses per identity, so the map cannot
 * order marks differently from the setup pages.
 */
export function buildConnectorIconMap(
  manifests: readonly ConnectorManifest[],
  templates: readonly OwnerConnectorTemplate[]
): Promise<ConnectorIconMap> {
  const layers = {
    bundled: bundledIconIdentities(),
    manifest: new Map<string, ConnectorIconLike>(),
    fallback: new Map<string, ConnectorIconLike>(),
    template: new Map<string, ConnectorIconLike>(),
  } satisfies Record<keyof DisplayMarkLayers, Map<string, ConnectorIconLike>>;
  // Manifest marks are already normalized (resolveManifestDisplayMark). Which
  // layer one belongs to follows the source it resolved from.
  for (const manifest of manifests) {
    indexConnectorIcon(
      layerForSource(layers, manifest.resolvedIconSource, manifest.icon),
      [manifest.connector_id, manifest.connector_key],
      validatedConnectorIcon(manifest.icon)
    );
  }
  // Only the explicit pair on a server-projected template can attach a bundled
  // mark to another identity. Resolve against the original corpus, not another
  // template's alias; an identity with its own bundled mark always keeps it.
  const templateBundledAliases = new Map<string, ConnectorIconLike>();
  for (const template of templates) {
    indexConnectorIcon(
      layers.template,
      [template.connector_id, template.connector_key],
      validatedConnectorIcon(template.icon)
    );
    const byId = template.connector_id ? resolveConnectorIcon(template.connector_id) : null;
    const byKey = template.connector_key ? resolveConnectorIcon(template.connector_key) : null;
    if (!byId && byKey) {
      indexConnectorIcon(templateBundledAliases, [template.connector_id], byKey);
    } else if (byId && !byKey) {
      indexConnectorIcon(templateBundledAliases, [template.connector_key], byId);
    }
  }
  for (const [key, icon] of templateBundledAliases) {
    if (!layers.bundled.has(key)) {
      layers.bundled.set(key, icon);
    }
  }
  const icons = new Map<string, ConnectorIconLike>();
  for (const key of new Set(Object.values(layers).flatMap((layer) => [...layer.keys()]))) {
    const { icon } = pickDisplayMark({
      bundled: layers.bundled.get(key),
      manifest: layers.manifest.get(key),
      fallback: layers.fallback.get(key),
      template: layers.template.get(key),
    });
    if (icon) {
      icons.set(key, icon);
    }
  }
  return Promise.resolve(Object.fromEntries(icons));
}

/**
 * The mark for a catalog entry: the map's choice, else the mark the entry
 * already carries. A key the map does not index must not discard that mark.
 */
export function catalogEntryIcon(
  entry: { readonly connectorKey: string; readonly icon?: ConnectorIconLike | null },
  icons: ConnectorIconMap
): ConnectorIconLike | null {
  return icons[connectorLookupKey(entry.connectorKey)] ?? validatedConnectorIcon(entry.icon) ?? null;
}
