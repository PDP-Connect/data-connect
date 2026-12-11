// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Seams for the scene world (e2e/scenes). A world runs this server with its
 * outside dependencies replaced at their network edge, so the server's own
 * code still does the work. Today one dependency needs a seam that `startServer`
 * options did not have: the connector registry (ghcr.io). The install service
 * keeps its catalog checks, rollback floor, locks, on-disk layout, activation
 * and manifest registration; the world replaces only the three calls that
 * reach the registry.
 *
 * Used by the scenes entry and tests, never imported by the shipped server.
 * The entry passes these dependencies explicitly; the shipped entry supplies none.
 * As an extra tool guard, accepted only when `PDPP_SCENE_WORLD=1` is in the server's
 * environment and NODE_ENV is not production. The scene entry refuses production
 * even when that flag is set.
 */

import type { ConnectorCatalogEntry, ConnectorCatalogSnapshot, InstallArtifact } from "../../server/connector-install/index.ts";

export const SCENE_WORLD_ENV = "PDPP_SCENE_WORLD";

export interface WorldSeams {
  readonly connectorRegistry?: {
    /** Replaces the signed catalog fetch. Throw the registry's own errors to fail. */
    readonly catalogLoader: (context?: { readonly bounded: boolean }) => Promise<readonly ConnectorCatalogEntry[] | ConnectorCatalogSnapshot>;
    /** Replaces the artifact download and verification: writes the verified layout into `root`. */
    readonly installArtifact: InstallArtifact;
    /** Replaces the fetch of the latest artifact's manifest. */
    readonly fetchCatalogManifest: (entry: ConnectorCatalogEntry) => Promise<unknown>;
  };
}

/** The install-service options a world supplies; empty when no world is running. */
export function worldConnectorRegistrySeams(
  seams: WorldSeams | undefined,
  env: NodeJS.ProcessEnv = process.env
): Partial<NonNullable<WorldSeams["connectorRegistry"]>> {
  if (!seams?.connectorRegistry) return {};
  if (env[SCENE_WORLD_ENV] !== "1" || env.NODE_ENV === "production") {
    throw new Error(`World seams are refused: ${SCENE_WORLD_ENV}=1 is not set or NODE_ENV is production. They are for the scene world only.`);
  }
  return seams.connectorRegistry;
}

/** Test-only startup: validate the world before any server initialization. */
export function startSceneServer(
  startServer: typeof import("../../server/index.ts")["startServer"],
  options: Parameters<typeof startServer>[0],
  seams: WorldSeams
) {
  const connectorRegistry = worldConnectorRegistrySeams(seams);
  return startServer(options, { connectorRegistry });
}
