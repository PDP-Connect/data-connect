// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { MANUAL_IMPORT_SET_IN_FLIGHT } from "./manual-import-set-evidence.ts";
import type { SystemScope } from "./person-scope.ts";
import { findClaimedManualImportSetIds, manualImportSetDirectory } from "./stores/manual-import-set-store.ts";

export function manualImportSetsForSourceDeletionSql(parameter: string): string {
  return `SELECT set_id, run_id, CASE
    WHEN released = 0 AND ${MANUAL_IMPORT_SET_IN_FLIGHT} THEN 1 ELSE 0
    END AS in_flight
    FROM manual_import_sets WHERE COALESCE(connection_id, requested_connection_id) = ${parameter}`;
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

/**
 * Earlier versions kept the files a person uploaded in the source's own folder, `<baseDir>/<connector>/<binding key>`.
 * Deletes that folder. A recorded path that is not such a folder is left alone.
 */
export async function removeSourceImportDirectory(
  baseDir: string | undefined,
  source: { sourceBinding: unknown; sourceBindingKey: string }
): Promise<void> {
  const { import_dir: importDir } = (source.sourceBinding ?? {}) as { import_dir?: unknown };
  if (!(baseDir && source.sourceBindingKey) || typeof importDir !== "string") return;
  const [connector, key, ...rest] = relative(resolve(baseDir), resolve(importDir)).split(sep);
  if (!connector || connector === ".." || key !== source.sourceBindingKey || rest.length > 0) return;
  await fs.rm(importDir, { force: true, recursive: true }).catch(() => undefined);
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
