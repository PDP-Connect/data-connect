// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { fileUploadCopy } from "./file-upload-copy.ts";

/** The server's reason when this source already has a sync, running or waiting for its owner. */
export function otherSyncInTheWay(code: string | undefined): boolean {
  return code === "run_already_active";
}

export function fileUploadSyncStartError(code: string | undefined, sourceName = "This source"): string {
  if (otherSyncInTheWay(code)) {
    return fileUploadCopy.uploaded + " " + sourceName + " is busy with another sync. Import them when it is done.";
  }
  return "Your files are uploaded, but the import didn’t start. Try again.";
}
