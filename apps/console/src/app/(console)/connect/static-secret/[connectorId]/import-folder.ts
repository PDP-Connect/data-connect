// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { CONNECTION_UPLOAD_MAX_FILES } from "pdpp-reference-implementation/manual-upload-limits";
import type { UploadChoice } from "./use-connection-file-upload.ts";

interface DirectoryEntry {
  readonly kind: "directory" | "file";
  readonly name: string;
}

interface Directory extends DirectoryEntry {
  readonly kind: "directory";
  values(): AsyncIterable<Directory | DirectoryFile>;
}

interface DirectoryFile extends DirectoryEntry {
  readonly kind: "file";
  getFile(): Promise<File>;
}

type DirectoryPicker = (options: { mode: "read" }) => Promise<Directory>;

export function readOnlyDirectoryPicker(): DirectoryPicker | undefined {
  const picker = (window as Window & { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker;
  return typeof picker === "function" ? picker.bind(window) : undefined;
}

export async function listImportFolder(root: Directory, signal: AbortSignal, onCount: (count: number) => void) {
  const files: UploadChoice[] = [];
  let count = 0;
  let lastUpdate = performance.now();
  async function visit(directory: Directory, prefix: string): Promise<void> {
    for await (const entry of directory.values()) {
      signal.throwIfAborted();
      const path = prefix + "/" + entry.name;
      if (entry.kind === "directory") {
        await visit(entry, path);
      } else {
        count++;
        if (count <= CONNECTION_UPLOAD_MAX_FILES) files.push({ file: await entry.getFile(), path });
      }
      if (performance.now() - lastUpdate >= 200) {
        onCount(count);
        lastUpdate = performance.now();
      }
    }
  }
  await visit(root, root.name);
  return { files, count };
}
