// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const LOCK_FILE_NAMES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"] as const;

/**
 * Names the code a connector run executes, or returns null when no name can be
 * trusted. A scan position a connector emitted means what that version of the
 * connector says it means, so a saved position may be reused only under the
 * identity it was saved under.
 *
 * - A release carries its artifact digest, which is the identity.
 * - A local connector has none. Its identity is the content of every command
 *   line argument that is a file under `executionRoot` (the entry script) and
 *   of the nearest package lock above each one, so a script edited in place, or
 *   one whose dependencies moved, gets a new identity under the same command
 *   line. Modules the entry script imports are not read; a connector that needs
 *   them covered ships a release digest.
 * - With no argument that is a file (the code is inline, or the command is a
 *   binary), nothing on disk can say which version ran, so there is no identity.
 */
export function connectorImplementationIdentity(input: {
  args: readonly string[];
  artifactDigest?: string | undefined;
  executionRoot: string;
}): string | null {
  if (input.artifactDigest) {
    return `artifact:${input.artifactDigest}`;
  }
  const parts: string[] = [];
  for (const arg of input.args) {
    const entry = resolve(input.executionRoot, arg);
    if (!isFile(entry)) {
      continue;
    }
    const lock = nearestLockFile(dirname(entry));
    parts.push(contentHash(entry), lock ? contentHash(lock) : "no-lock");
  }
  return parts.length === 0 ? null : `files:${createHash("sha256").update(parts.join("\n")).digest("hex")}`;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function contentHash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function nearestLockFile(startDir: string): string | null {
  let dir = startDir;
  for (;;) {
    for (const name of LOCK_FILE_NAMES) {
      const candidate = join(dir, name);
      if (isFile(candidate)) {
        return candidate;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}
