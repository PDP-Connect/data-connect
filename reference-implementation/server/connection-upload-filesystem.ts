// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, opendir, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";

export function uploadPathMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export async function syncUploadDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const directory = await open(path, "r");
  try { await directory.sync(); }
  finally { await directory.close(); }
}

export async function syncUploadParents(path: string): Promise<void> {
  if (process.platform === "win32") return;
  for await (const entry of await opendir(path)) {
    if (entry.isDirectory()) await syncUploadParents(join(path, entry.name));
  }
  await syncUploadDirectory(path);
}

// Node's recursive removal queues the entire contents of a wide directory.
export async function removeUploadTree(path: string): Promise<void> {
  const directory = await opendir(path).catch((error: unknown) => {
    if (uploadPathMissing(error)) return null;
    throw error;
  });
  if (!directory) return;
  for await (const entry of directory) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await removeUploadTree(child);
    else await unlink(child);
  }
  await rmdir(path);
}

export async function digestUploadFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes as Buffer);
  return hash.digest("hex");
}
