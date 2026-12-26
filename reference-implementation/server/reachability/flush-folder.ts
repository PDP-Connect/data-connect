// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { open } from "node:fs/promises";

/**
 * Flush a folder, so that a file renamed into it keeps its name after a power loss. Windows has no folder flush (it
 * refuses with EPERM) and its file system journals the entry itself: there, and only there, this does nothing.
 */
export async function flushFolder(folder: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform === "win32") return;
  const handle = await open(folder, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
