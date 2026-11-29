// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Same-root repair; the caller has checked the parent for symbolic links. Phases: move the recorded root
 * to `<backup>/previous`, publish the replacement, and on failure move the saved root back. If that fails,
 * the backup holds the only copy: it is kept and the error names it. A kill between the move and the
 * publish leaves no root; restoreAbandonedRoot moves the copy back before the next install.
 * A root has one repair backup, at a fixed name, so a restore is exact and a killed repair leaks nothing:
 * the next repair replaces it, and the next install that finds the root verified discards it.
 */
import { lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Name prefix of the install transactions beside a root, which is named by its digest. */
export function installTransactionPrefix(root: string): string {
  return `.${basename(root).replace(":", "-")}-install-`;
}

export function repairBackupOf(root: string): string {
  return join(dirname(root), `${installTransactionPrefix(root)}repair`);
}

/**
 * Remove a folder, or fail naming it and the cause. On Windows a file held open by a connector process,
 * a virus scanner or an indexer makes removal fail (EPERM, EBUSY); the owner must free or delete the folder.
 */
export function removeFolderOrExplain(folder: string): void {
  try {
    rmSync(folder, { force: true, recursive: true });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not remove the folder ${folder} (${cause}). Close anything using it, or delete it, then install again.`,
      { cause: error }
    );
  }
}

export async function replaceRoot<T>(root: string, publish: () => Promise<T>): Promise<T> {
  const backup = repairBackupOf(root);
  // A backup found here belongs to a repair that was killed; the root present now is being repaired
  // from a verified artifact, so that backup is redundant.
  removeFolderOrExplain(backup);
  mkdirSync(backup);
  const saved = join(backup, "previous");
  let keepBackup = false;
  try {
    renameSync(root, saved);
    try {
      return await publish();
    } catch (error) {
      keepBackup = true;
      try {
        renameSync(saved, root);
      } catch (restoreError) {
        const reason = restoreError instanceof Error ? restoreError.message : String(restoreError);
        throw new Error(`Connector repair failed; the previous root is kept in ${backup}: ${reason}`, { cause: error });
      }
      keepBackup = false;
      throw error;
    }
  } finally {
    // The root is back or the replacement is published and recorded; either way the backup is redundant,
    // and failing to remove it must not turn a finished install into an error or hide the real one.
    if (!keepBackup) {
      discardRepairBackup(root);
    }
  }
}

export function restoreAbandonedRoot(root: string): void {
  const backup = repairBackupOf(root);
  if (isDirectory(join(backup, "previous"))) {
    renameSync(join(backup, "previous"), root);
    rmSync(backup, { force: true, recursive: true });
  }
}

/** The root is present and verified, so a repair backup left by a killed repair is redundant. */
export function discardRepairBackup(root: string): void {
  try {
    rmSync(repairBackupOf(root), { force: true, recursive: true });
  } catch {
    // Redundant bytes only; the next install tries again.
  }
}

function isDirectory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}
