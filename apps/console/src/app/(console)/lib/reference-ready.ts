// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { existsSync } from "node:fs";

/**
 * False while the reference server's supervisor has not yet written its ready file,
 * which is how a deployment says the server is still starting. With no ready file
 * configured there is no such signal, so the server counts as started.
 */
export function referenceHasStarted(): boolean {
  const readyFile = process.env.PDPP_REFERENCE_READY_FILE?.trim();
  return !readyFile || existsSync(readyFile);
}
