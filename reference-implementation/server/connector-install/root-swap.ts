// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Same-root repair; the caller has checked the parent for symbolic links. Phases: move the recorded root
 * to `<backup>/previous`, publish the replacement, and on failure move the saved root back. If that fails,
 * the backup holds the only copy: it is kept and the error names it. A kill between the move and the
 * publish leaves no root; restoreAbandonedRoot moves the copy back before the next install.
 */
import { lstatSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Name prefix of the install transactions beside a root, which is named by its digest. */
export function installTransactionPrefix(root: string): string {
  return `.${basename(root).replace(":", "-")}-install-`;
}

export async function replaceRoot<T>(root: string, publish: () => Promise<T>): Promise<T> {
  const backup = mkdtempSync(join(dirname(root), installTransactionPrefix(root)));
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
    if (!keepBackup) {
      rmSync(backup, { force: true, recursive: true });
    }
  }
}

export function restoreAbandonedRoot(root: string): void {
  for (const name of readdirSync(dirname(root))) {
    const backup = join(dirname(root), name);
    const saved = join(backup, "previous");
    if (name.startsWith(installTransactionPrefix(root)) && isDirectory(backup) && isDirectory(saved)) {
      renameSync(saved, root);
      rmSync(backup, { force: true, recursive: true });
      return;
    }
  }
}

function isDirectory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}
