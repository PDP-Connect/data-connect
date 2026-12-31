// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The server's reason when this source already has a sync, running or waiting for its owner. */
export function otherSyncInTheWay(code: string | undefined): boolean {
  return code === "run_already_active";
}

export function fileUploadSyncStartError(code: string | undefined, sourceName = "This source"): string {
  if (otherSyncInTheWay(code)) {
    return `The files were saved. ${sourceName} is already syncing or waiting for you. Start a new sync when that one has ended.`;
  }
  return "The files were saved. The sync couldn’t start. Try again.";
}
