// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { MANUAL_IMPORT_SET_IN_FLIGHT } from "./manual-import-set-evidence.ts";
import { manualImportSetDirectory } from "./stores/manual-import-set-store.ts";

export function manualImportSetsForSourceDeletionSql(parameter: string): string {
  return `SELECT set_id, run_id, CASE
    WHEN released = 0 AND ${MANUAL_IMPORT_SET_IN_FLIGHT} THEN 1 ELSE 0
    END AS in_flight
    FROM manual_import_sets WHERE connection_id = ${parameter}`;
}

export interface ManualImportSetForSourceDeletion {
  in_flight: number;
  run_id: string | null;
  set_id: string;
}

/**
 * Detach the inputs immediately before the database cascade. If staging or
 * the transaction fails, restore the directories that already moved. After
 * commit the ordinary abandoned-upload sweep can retry a failed trash purge.
 */
export async function withManualImportSetDeletion<T>(
  baseDir: string | undefined,
  removeSource: (detach: (sets: readonly ManualImportSetForSourceDeletion[]) => void) => T | Promise<T>
): Promise<T> {
  let trash: string | undefined;
  const moved: { source: string; destination: string }[] = [];
  const detach = (sets: readonly ManualImportSetForSourceDeletion[]) => {
    if (!baseDir || !sets.length) return;
    const parent = join(baseDir, "_staging", "_deleted_sources");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    trash = mkdtempSync(join(parent, "source-"));
    for (const { set_id } of sets) {
      const source = manualImportSetDirectory(baseDir, set_id);
      const destination = join(trash, set_id);
      try {
        renameSync(source, destination);
        moved.push({ source, destination });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
  };

  let result: T;
  try {
    result = await removeSource(detach);
  } catch (err) {
    for (const { source, destination } of moved.reverse()) renameSync(destination, source);
    if (trash) rmSync(trash, { recursive: true, force: true });
    throw err;
  }

  if (trash) {
    try {
      rmSync(trash, { recursive: true, force: true });
    } catch {
      // The committed source is gone. The staging sweep retries this trash.
    }
  }
  return result;
}
