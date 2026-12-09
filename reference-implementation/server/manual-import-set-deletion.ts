// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs/promises";
import { MANUAL_IMPORT_SET_IN_FLIGHT } from "./manual-import-set-evidence.ts";
import type { SystemScope } from "./person-scope.ts";
import { findClaimedManualImportSetIds, manualImportSetDirectory } from "./stores/manual-import-set-store.ts";

export function manualImportSetsForSourceDeletionSql(connectionParameter: string, ownerParameter: string): string {
  return `SELECT set_id, run_id, CASE
    WHEN released = 0 AND ${MANUAL_IMPORT_SET_IN_FLIGHT} THEN 1 ELSE 0
    END AS in_flight
    FROM manual_import_sets WHERE COALESCE(connection_id, requested_connection_id) = ${connectionParameter}
    AND owner_subject_id = ${ownerParameter}`;
}

export interface ManualImportSetForSourceDeletion {
  in_flight: number;
  run_id: string | null;
  set_id: string;
}

/** A failed unlink leaves an unclaimed directory for the next sweep. */
export async function removeManualImportSetDirectories(
  baseDir: string | undefined,
  sets: readonly { set_id: string }[]
): Promise<void> {
  if (!baseDir) return;
  await Promise.allSettled(
    sets.map(({ set_id }) => fs.rm(manualImportSetDirectory(baseDir, set_id), { recursive: true, force: true }))
  );
}

export async function cleanUnclaimedManualImportSets(scope: SystemScope, baseDir: string): Promise<void> {
  const root = manualImportSetDirectory(baseDir, "");
  const entries = await fs.readdir(root, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  const directories = entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
  if (!directories.length) return;

  // Read after listing the directories: a publisher commits the claim before
  // creating its directory, and claim ids are never reused.
  const claimed = await findClaimedManualImportSetIds(scope, directories);
  await removeManualImportSetDirectories(baseDir, directories.filter(id => !claimed.has(id)).map(set_id => ({ set_id })));
}
