// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { basename } from "node:path"

// How a build script starts pnpm. When pnpm started the script, it sets
// npm_execpath to its own executable: a native binary in pnpm 12, a JavaScript
// entry in older versions that needs a Node to run it. Anything else (npm's
// CLI under a `npm run` start, or no wrapper at all) falls back to the pnpm on
// PATH, which package.json's packageManager field pins through Corepack.
export function pnpmCommand(options = {}) {
  const {
    env = process.env,
    nodePath = process.execPath,
    platformName = process.platform,
  } = options
  const execPath = env.npm_execpath
  if (execPath && /pnpm/i.test(basename(execPath)) && existsSync(execPath)) {
    return /\.[cm]?js$/.test(execPath)
      ? { command: nodePath, args: [execPath], shell: false }
      : { command: execPath, args: [], shell: false }
  }
  // pnpm.cmd is a batch shim: Windows only runs it through a shell.
  return platformName === "win32"
    ? { command: "pnpm.cmd", args: [], shell: true }
    : { command: "pnpm", args: [], shell: false }
}

/** Runs `pnpm <args>` and returns the spawnSync result. */
export function spawnPnpm(args, options = {}) {
  const { command, args: prefix, shell } = pnpmCommand({
    env: options.env ?? process.env,
    nodePath: options.nodePath,
  })
  const { nodePath: _nodePath, ...spawnOptions } = options
  return spawnSync(command, [...prefix, ...args], { shell, ...spawnOptions })
}
