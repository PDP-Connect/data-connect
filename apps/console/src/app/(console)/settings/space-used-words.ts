// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatStorageBytes } from "@pdpp/operator-ui/lib/storage-footprint";

/** Said where a size has never been worked out yet. A size being recounted shows its last value instead. */
export const WORKING_OUT_THE_SIZE = "Working out the size";

/** Space used, as People and Storage say it: the size, or that it is still being worked out. Never a dash. */
export function spaceUsedWords(bytes: number | null): string {
  return bytes === null ? WORKING_OUT_THE_SIZE : formatStorageBytes(bytes);
}
