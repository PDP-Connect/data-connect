// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The words for a file that comes with a folder. What each of them holds is for the source's own text to say. */

import { countWords } from "@pdpp/display/plain-words";
import { DEFAULT_LANGUAGE } from "../../../history/day-cut.ts";

export const fileUploadCopy = {
  folderHelp: "Choose the folder in the same import as the file. On its own it brings nothing. A folder with many files can take a few minutes to appear here.",
  folderLabel: "The folder that goes with this file",
  folderWithoutPaths: "This browser doesn’t say where the files belong in their folder. Use a ZIP of the folder instead, or open this page in an up-to-date Chrome.",
  importAgainWithFolder: "Import a newer file or add its folder",
  keepOpen: "Keep this page open until the upload ends.",
  withoutFolder: "No folder chosen. This import brings only what is in the file.",
} as const;

/** What came with the file in use, so that a folder left out is seen. */
export function folderInUse(upload: { readonly files: readonly { readonly archive?: true; readonly path: string }[]; readonly folder?: { readonly file_count: number } }): string {
  if (upload.files.some((file) => file.archive)) return "with a ZIP";
  // The file itself is one of them.
  const count = (upload.folder?.file_count ?? upload.files.length) - 1;
  return count > 0 ? `with a folder of ${countWords(count, { one: "file", other: "files" }, DEFAULT_LANGUAGE)}` : "without a folder";
}
