// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { lstat, opendir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";

/**
 * The folders and files that DataConnect's earlier way of collecting data wrote to. `~/.dataconnect` itself is
 * never one of them: config.json, browsers/ and remote-* in it are in use today.
 */
export function earlierVersionPlaces(appData: string, home: string): { files: string[]; folders: string[] } {
  const dataconnect = join(home, ".dataconnect");
  return {
    folders: [
      join(appData, "exported_data"),
      join(dataconnect, "pdpp-browser-leases"),
      join(dataconnect, "browser-profiles"),
      join(dataconnect, "pdpp-imports"),
      join(dataconnect, "raw-exports"),
      join(dataconnect, "data"),
      join(home, "data-connect", "data"),
      join(home, "data-connect", "personal-server"),
      join(home, "dev.dataconnect"),
      join(dataconnect, "personal-server"),
      // Until 0.7.10 the app was called DataBridge, with a data folder of its own beside today's.
      join(dirname(appData), "dev.databridge", "exported_data"),
      join(home, ".databridge", "browser-profiles"),
    ],
    files: [
      // Every record that the last runs collected, beside how far they had come.
      join(dataconnect, "pdpp-collection-state.json"),
      // The accounts that were connected, with their names.
      join(dataconnect, "pdpp-connections.json"),
    ],
  };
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

/** Looks at a file's size and does not open it. Anything but a file with content counts as empty. */
async function isAFileWithContent(file: string): Promise<boolean> {
  try {
    const found = await lstat(file);
    return found.isFile() && found.size > 0;
  } catch {
    return false;
  }
}

/** Another tool can make `~/.dataconnect` a link to its own folder. What is behind the link may be in use there. */
async function isALink(folder: string): Promise<boolean> {
  try {
    return (await lstat(folder)).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The earlier version's folders and files that exist and hold something, in a fixed order. */
export async function findEarlierVersionData(appData: string, home: string): Promise<string[]> {
  const dataconnect = join(home, ".dataconnect");
  const linked = await isALink(dataconnect);
  const mayBeOurs = (place: string) => !(linked && place.startsWith(dataconnect + sep));
  const places = earlierVersionPlaces(appData, home);
  const files = places.files.filter(mayBeOurs);
  const folders = places.folders.filter(mayBeOurs);
  const found = await Promise.all([...folders.map(hasAnEntry), ...files.map(isAFileWithContent)]);
  return [...folders, ...files].filter((_place, index) => found[index]);
}

/**
 * The same for the computer this console runs on. Only the desktop app has such places. It gives the
 * console `PDPP_DATA_DIR`, one folder inside its own data folder (src-tauri/src/unified.rs).
 */
export async function loadEarlierVersionData(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): Promise<string[]> {
  if (env.PDPP_MANAGED_DESKTOP_HOST !== "1" || !env.PDPP_DATA_DIR) return [];
  return await findEarlierVersionData(dirname(env.PDPP_DATA_DIR), home);
}
