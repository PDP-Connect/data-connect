// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { getStoredConnectorManifest, normalizeConnectorManifestForStorage, registerConnector } from "../auth.ts";
import { canonicalConnectorKeyFromManifest } from "../connector-key.ts";
import { validateConnectorManifest } from "../connector-manifest-validation.ts";
import { deviceProfileOverStored, pinnedLocalCollectorManifest } from "../local-collector-profiles.ts";
import { systemScope } from "../person-scope.ts";
import { markRenamedRecords } from "../records-renamed-notice.ts";
import { runRecordDerivedRepairRound, whenRecordDerivedRepairsSettled } from "../record-derived-repair.ts";
import { reconcileConnectorSearchIndexScopes } from "../search-index-reconcile.ts";
import type { InstalledManifestProvenance } from "./index.ts";
import { leaveNewStreamsOff } from "./new-streams-off.ts";

/**
 * Manifest registration for the OCI installer, split at the lock boundary.
 *
 * A connector the local collector runs on the owner's device keeps its pinned
 * profile: the device executes that release, so a catalog install of the same
 * key must not replace the manifest the server validates its uploads against.
 * Both functions below act on the pinned profile for such a connector, over
 * what is stored (`deviceProfileOverStored`).
 *
 * `registerManifest` runs inside the install file lock and the connector
 * lifecycle transaction. It persists the manifest and, in the same
 * transaction, queues the derived repair: record-column re-derivation per
 * (connection, stream) and dirty search-index scopes. Nothing in it grows
 * with the record count.
 *
 * `repairManifestDerivedState` runs after both locks are released. It works
 * through that queue in bounded chunks. When the process stops midway, the
 * queue keeps the rest and the maintenance sweep resumes it.
 */
async function effectiveManifest(manifest: Record<string, unknown>): Promise<Record<string, unknown>> {
  const connectorId = manifest.connector_id;
  const pinned = typeof connectorId === "string" ? pinnedLocalCollectorManifest(connectorId) : null;
  return pinned ? deviceProfileToStore(pinned) : manifest;
}

/**
 * The pinned profile over what is stored, also when this server can no longer read the stored manifest as a whole: what
 * was collected before must stay declared. Kinds of record that it cannot read either are left out, so the connector
 * itself works again.
 */
export async function deviceProfileToStore<T extends Record<string, unknown>>(pinned: T): Promise<T> {
  const merged = deviceProfileOverStored(pinned, await getStoredConnectorManifest(String(pinned.connector_id)));
  try {
    validateConnectorManifest(normalizeConnectorManifestForStorage(merged).storedManifest, "invalid_request");
    return merged;
  } catch {
    return pinned;
  }
}

// A manifest publication queues repair rows for every connection of the connector, whoever owns it, and leaves the
// streams it adds off for every one of them.
const RECORD_DERIVED_REPAIR_SCOPE = systemScope("repair record columns after a connector manifest publication");
const ADDED_STREAMS_SCOPE = systemScope("leave newly added streams off in source settings");

export const leaveAddedStreamsOff = (connectorId: string, installed: unknown, update: unknown): Promise<void> =>
  leaveNewStreamsOff(ADDED_STREAMS_SCOPE, connectorId, installed, update);

export const installedConnectorManifestRegistration = {
  async registerManifest(
    manifest: Record<string, unknown>,
    provenance?: InstalledManifestProvenance,
    options?: { skipIfAlreadyRegistered?: boolean }
  ): Promise<string> {
    const effective = await effectiveManifest(manifest);
    const connectorId = await registerConnector(effective, {
      keepServerMadeSourceId: effective !== manifest,
      queueDerivedRepair: true,
      replaceAcceptedDigest: true,
      skipDerivedRepair: true,
      skipIfAlreadyRegistered: options?.skipIfAlreadyRegistered === true,
      verifiedSourceDeclaration: effective === manifest && provenance?.sourceDeclarationVerified === true,
    });
    // Only a registration that succeeded renames anything. If the process stops here, the next start-up does this.
    await markRenamedRecords(connectorId);
    return connectorId;
  },
  repairManifestDerivedState: async (
    manifest: Record<string, unknown>,
    signal?: AbortSignal,
    repairOptions?: { readonly stopGraceMs?: number }
  ): Promise<string> => {
    const effective = await effectiveManifest(manifest);
    const connectorId = canonicalConnectorKeyFromManifest(effective) ?? effective.connector_id;
    if (typeof connectorId !== "string") throw new Error("Connector manifest has no key for derived repair");
    try {
      const columns = await runRecordDerivedRepairRound(RECORD_DERIVED_REPAIR_SCOPE, {
        connectorId,
        ...(signal ? { signal } : {}),
        ...(repairOptions?.stopGraceMs === undefined ? {} : { stopGraceMs: repairOptions.stopGraceMs }),
      });
      signal?.throwIfAborted();
      await reconcileConnectorSearchIndexScopes(connectorId, signal);
      if (columns.failed > 0) {
        throw new Error(
          `Record column repair failed for ${String(columns.failed)} stream(s) of ${connectorId}; they stay queued and the maintenance sweep retries them.`
        );
      }
    } finally {
      // A stopped round gives up on a blocked write after its grace and returns. This function returns only when that
      // write is over: the install service starts the next connector's repair when it returns, and that repair must
      // not begin on storage the first one's write still holds.
      await whenRecordDerivedRepairsSettled();
    }
    return connectorId;
  },
};
