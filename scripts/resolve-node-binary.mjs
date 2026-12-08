// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { resolve } from "node:path"

/** Resolve a configured executable before its child process changes cwd. */
export function resolveNodeBinary(nodeBinary, callerCwd = process.cwd()) {
  return resolve(callerCwd, nodeBinary)
}
