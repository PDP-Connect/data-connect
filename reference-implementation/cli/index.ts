#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { __test as mainInternals, main } from "./main.ts";

export { legacyAliasHint } from "./main.ts";
export { main };

function isCliEntryPoint(invoked: string | undefined = process.argv[1], moduleUrl: string = import.meta.url): boolean {
  try {
    if (!invoked) {
      return false;
    }
    return realpathSync(invoked) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

export const __test = { ...mainInternals, isCliEntryPoint };

if (isCliEntryPoint()) {
  void main(process.argv.slice(2), {
    stderr: process.stderr,
    stdout: process.stdout,
    onExit: (code) => process.exit(code),
  }).then((exitCode) => {
    process.exitCode = exitCode;
  });
}
