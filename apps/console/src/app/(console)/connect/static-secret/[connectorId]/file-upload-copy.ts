// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords } from "@pdpp/display/plain-words";
import { DEFAULT_LANGUAGE } from "../../../history/day-cut.ts";
import { formatBytes } from "../../../sources/add/connect-copy.ts";

export function oversizedFolderWords(count: number, maxFileBytes: number | null) {
  const limit = maxFileBytes === null ? "your server accepts." : formatBytes(maxFileBytes) + ", the most your server accepts.";
  return countWords(count, {
    one: "file wasn’t added. It is larger than " + limit,
    other: "files weren’t added. They are larger than " + limit,
  }, DEFAULT_LANGUAGE);
}

export const fileUploadCopy = {
  addedSince: "Files you added to the folder since then aren’t part of this upload. Choose the folder again after the import to add them.",
  chooseFile: "Choose the file first.",
  emptyFolder: "There are no unchanged files left to add from this folder.",
  uploaded: "Your files are uploaded.",
  folderLabel: "Add the folder that goes with this file",
  folderUnavailable: "This browser can’t open a folder for this page. Update it, try another browser, or use a computer.",
  keepFolderOpen: "Keep this page open and the screen on. If you switch apps or lock the phone, the upload pauses. It goes on when you come back.",
  keepOpen: "Keep this page open.",
  nothingSaved: "The upload stopped. Nothing is saved yet.",
  stopped: "The upload stopped. What is saved stays saved. Try again.",
} as const;

/** Old folder receipts count the primary file. Folder attachments count only the new files. */
export function numberOfFolderFiles(upload: {
  readonly files: readonly { readonly path: string; readonly archive?: true }[];
  readonly folder?: { readonly file_count: number; readonly omitted?: readonly number[] } | undefined;
  readonly reused_primary?: true | undefined;
}): number | null {
  if (upload.folder) return upload.folder.file_count - (upload.folder.omitted?.length ?? 0) - Number(!upload.reused_primary);
  if (upload.files.some((entry) => entry.archive)) return null;
  return upload.files.filter((entry) => entry.path.includes("/")).length;
}
