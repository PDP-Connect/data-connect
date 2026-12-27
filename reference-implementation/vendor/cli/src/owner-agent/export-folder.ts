// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The folder an export writes to. Always new, and readable by its owner only. INCOMPLETE.txt stays in it until the
 * very end, and a file carries `.partial` until it is whole, so a crash never leaves something that looks finished.
 */
import { createHash } from "node:crypto";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

const INCOMPLETE = "INCOMPLETE.txt";
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

export interface WrittenFile {
  bytes: number;
  /** Below the export folder, with forward slashes. */
  path: string;
  sha256: string;
}

const shortHash = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 8);

/** A name every file system takes. The part that tells two names apart is added only where the readable part cannot. */
function portableName(name: string, id: string, taken: Set<string>): string {
  const readable = name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  let chosen = readable && !DEVICE_NAME.test(readable) ? readable : `item-${shortHash(id)}`;
  if (taken.has(chosen)) chosen = `${chosen}-${shortHash(id)}`;
  for (let n = 2; taken.has(chosen); n += 1) chosen = `${readable || "item"}-${shortHash(id)}-${n}`;
  taken.add(chosen);
  return chosen;
}

export class ExportFolder {
  readonly path: string;
  readonly #taken = new Map<string, Set<string>>();

  private constructor(path: string) {
    this.path = path;
  }

  /** Fails with EEXIST when anything is at `path` already, an empty folder too. */
  static async create(path: string): Promise<ExportFolder> {
    const folder = new ExportFolder(resolve(path));
    await mkdir(folder.path, { mode: 0o700 });
    await folder.#writeNew(INCOMPLETE, "This export is not complete. Do not rely on it, and do not delete anything because of it.\n");
    return folder;
  }

  /** A new folder in `parent` ("" is the export folder), named after `name`; `id` tells equal names apart. */
  async folder(parent: string, name: string, id: string): Promise<string> {
    const path = this.#name(parent, name, id, "");
    await mkdir(join(this.path, path), { mode: 0o700 });
    return path;
  }

  /**
   * Writes one file. `write` returns true when the file is whole, and only then the file gets its name. False means
   * start anew: the file is emptied and `write` is called again.
   */
  async file(
    parent: string,
    name: string,
    id: string,
    extension: string,
    write: (append: (chunk: Uint8Array | string) => Promise<void>, written: () => { bytes: number; sha256: string }) => Promise<boolean>
  ): Promise<WrittenFile> {
    const path = this.#name(parent, name, id, extension);
    const partial = join(this.path, `${path}.partial`);
    const handle = await open(partial, "wx", 0o600);
    let done = { bytes: 0, sha256: "" };
    try {
      let whole = false;
      while (!whole) {
        await handle.truncate(0);
        const hash = createHash("sha256");
        let bytes = 0;
        whole = await write(
          async (chunk) => {
            const data = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
            for (let sent = 0; sent < data.byteLength; ) {
              const { bytesWritten } = await handle.write(data, sent, data.byteLength - sent, bytes + sent);
              sent += bytesWritten;
            }
            hash.update(data);
            bytes += data.byteLength;
          },
          () => ({ bytes, sha256: hash.copy().digest("hex") })
        );
        done = { bytes, sha256: hash.digest("hex") };
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(partial, join(this.path, path));
    return { ...done, path };
  }

  /** Writes the list of contents, and only when everything is there takes the word "incomplete" away. */
  async finish(contents: unknown, complete: boolean): Promise<void> {
    await this.#writeNew("contents.json", `${JSON.stringify(contents, null, 2)}\n`);
    if (complete) await unlink(join(this.path, INCOMPLETE));
  }

  #name(parent: string, name: string, id: string, extension: string): string {
    let taken = this.#taken.get(parent);
    if (!taken) this.#taken.set(parent, (taken = new Set()));
    const own = portableName(name, id, taken) + extension;
    return parent ? `${parent}/${own}` : own;
  }

  async #writeNew(name: string, text: string): Promise<void> {
    const handle = await open(join(this.path, name), "wx", 0o600);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}
