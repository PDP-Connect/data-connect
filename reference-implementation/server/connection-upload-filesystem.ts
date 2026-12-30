// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { type FileHandle, open, opendir, rmdir, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

export function uploadPathMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export async function syncUploadDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const directory = await open(path, "r");
  try { await directory.sync(); }
  finally { await directory.close(); }
}

const DIRECTORY_BATCH = 128;

/** Close each directory before moving on. Spill a wide frontier onto the data disk. */
async function walkUploadTree(root: string, visit: { file?: (path: string) => Promise<void>; directory?: (path: string) => Promise<void> }) {
  const pending = [root];
  let spool: FileHandle | undefined;
  let offset = 0;
  let end = 0;
  const length = Buffer.alloc(4);

  async function enqueue(path: string) {
    if (pending.length < DIRECTORY_BATCH) {
      pending.push(path);
      return;
    }
    if (!spool) {
      const spoolPath = join(dirname(root), `.upload-walk-${randomUUID()}`);
      spool = await open(spoolPath, "wx+", 0o600);
      // Keep the open file reachable only by this walk, even if the process dies.
      try { await unlink(spoolPath); }
      catch (error) {
        await spool.close();
        spool = undefined;
        throw error;
      }
    }
    const name = Buffer.from(path);
    length.writeUInt32LE(name.byteLength);
    const entry = Buffer.concat([length, name]);
    await spool.writeFile(entry);
    end += entry.byteLength;
  }

  async function next(): Promise<string | undefined> {
    if (pending.length > 0) return pending.pop();
    if (!spool || offset === end) return;
    const header = await spool.read(length, 0, length.byteLength, offset);
    if (header.bytesRead !== length.byteLength) throw new Error("Could not read the upload directory walk.");
    const name = Buffer.alloc(length.readUInt32LE());
    const entry = await spool.read(name, 0, name.byteLength, offset + length.byteLength);
    if (entry.bytesRead !== name.byteLength) {
      throw new Error("Could not read the upload directory walk.");
    }
    offset += header.bytesRead + entry.bytesRead;
    return name.toString("utf8");
  }

  try {
    for (let path = await next(); path !== undefined; path = await next()) {
      for await (const entry of await opendir(path)) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) await enqueue(child);
        else if (visit.file) await visit.file(child);
      }
      await visit.directory?.(path);
    }
  } finally {
    await spool?.close();
  }
}

export async function syncUploadParents(path: string): Promise<void> {
  if (process.platform === "win32") return;
  // Every directory is durable before the caller publishes the tree.
  await walkUploadTree(path, { directory: syncUploadDirectory });
}

export async function measureUploadTree(path: string): Promise<number> {
  let bytes = 0;
  try {
    await walkUploadTree(path, { file: async (file) => { bytes += (await stat(file)).size; } });
    return bytes;
  } catch (error) {
    if (uploadPathMissing(error)) return 0;
    throw error;
  }
}

// Drain each batch before taking another. Removal needs no scratch space even
// on a full disk, and the parent handle is closed before visiting a child.
export async function removeUploadTree(path: string): Promise<void> {
  for (;;) {
    const directory = await opendir(path).catch((error: unknown) => {
      if (uploadPathMissing(error)) return null;
      throw error;
    });
    if (!directory) return;
    const children: string[] = [];
    for await (const entry of directory) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        children.push(child);
        if (children.length === DIRECTORY_BATCH) break;
      } else {
        await unlink(child);
      }
    }
    for (const child of children) await removeUploadTree(child);
    if (children.length < DIRECTORY_BATCH) {
      await rmdir(path);
      return;
    }
  }
}

export async function digestUploadFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes as Buffer);
  return hash.digest("hex");
}
