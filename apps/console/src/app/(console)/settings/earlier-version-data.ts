// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { opendir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * The folders that DataConnect's earlier way of collecting data wrote to. `~/.dataconnect` itself is
 * never one of them: config.json, browsers/ and remote-* in it are in use today.
 */
export function earlierVersionFolders(appData: string, home: string): string[] {
  const dataconnect = join(home, ".dataconnect");
  return [
    join(appData, "exported_data"),
    join(dataconnect, "pdpp-browser-leases"),
    join(dataconnect, "browser-profiles"),
    join(dataconnect, "pdpp-imports"),
    join(dataconnect, "raw-exports"),
    join(home, "data-connect", "personal-server"),
    join(home, "dev.dataconnect"),
    join(dataconnect, "personal-server"),
  ];
}

/** Reads one entry's name at most, and no file. A folder that is missing or cannot be read counts as empty. */
async function hasAnEntry(folder: string): Promise<boolean> {
  try {
    const directory = await opendir(folder);
    try {
      return (await directory.read()) !== null;
    } finally {
      await directory.close();
    }
  } catch {
    return false;
  }
}

/** The earlier version's folders that exist and hold something, in a fixed order. */
export async function findEarlierVersionData(appData: string, home: string): Promise<string[]> {
  const folders = earlierVersionFolders(appData, home);
  const found = await Promise.all(folders.map(hasAnEntry));
  return folders.filter((_folder, index) => found[index]);
}

/**
 * The same for the computer this console runs on. Only the desktop app has such folders. It gives the
 * console `PDPP_DATA_DIR`, one folder inside its own data folder (src-tauri/src/unified.rs).
 */
export async function loadEarlierVersionData(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): Promise<string[]> {
  if (env.PDPP_MANAGED_DESKTOP_HOST !== "1" || !env.PDPP_DATA_DIR) return [];
  return await findEarlierVersionData(dirname(env.PDPP_DATA_DIR), home);
}
