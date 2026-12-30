// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { connectionUploadPathKey } from "./manual-upload-limits.ts";

const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

export function safeConnectionUploadPath(path: string): boolean {
  return Buffer.byteLength(path) <= 1024 && !/[\\:<>"|?*\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(path) &&
    path.split("/").every((part) => part !== "" && Buffer.byteLength(part) <= 255 && !/[. ]$/.test(part) && !DEVICE_NAME.test(part));
}

/** A portable tree with each path named once, including on case-insensitive disks. */
export function validConnectionUploadTree(files: readonly string[], emptyDirectories: readonly string[] = []): boolean {
  const spellings = new Map<string, string>();
  const types = new Map<string, "file" | "directory">();
  const children = (path: string, final: "file" | "directory") => {
    if (!safeConnectionUploadPath(path)) return false;
    const parts = path.split("/");
    return parts.every((_, index) => {
      const written = parts.slice(0, index + 1).join("/");
      const key = written.normalize("NFC").toLowerCase();
      const type = index === parts.length - 1 ? final : "directory";
      const previous = spellings.get(key);
      if (previous !== undefined && (previous !== written || types.get(key) !== type || type === "file")) return false;
      spellings.set(key, written);
      types.set(key, type);
      return true;
    });
  };
  return emptyDirectories.every((path) => children(path, "directory")) && files.every((path) => children(path, "file"));
}

/** A sorted path can share only identically spelled parent components with its neighbour. */
export function sameConnectionUploadParents(previous: string, next: string, previousIsDirectory: boolean): boolean {
  const prior = connectionUploadPathKey(previous);
  const current = connectionUploadPathKey(next);
  if (!previousIsDirectory && current.startsWith(prior + "\0")) return false;

  const left = prior.split("\0");
  const right = current.split("\0");
  const leftOriginal = previous.split("/");
  const rightOriginal = next.split("/");
  for (let i = 0; i < left.length && left[i] === right[i]; i++) {
    if (leftOriginal[i] !== rightOriginal[i]) return false;
  }
  return true;
}
