// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// A private folder for one reachability test to build its state in.
//
// Gozar refuses a state folder when any folder above it can be written by other accounts, so the parent
// the test folders share (`$TEST_TMPDIR`, else `$HOME/.tmp`) must itself be private. Every file asks for
// it here, so it is made 0700 whichever file runs first and whatever the account's umask (a mode given to
// mkdir can only be narrowed by the umask, never widened). A parent that already exists and can be written
// by others is named and refused here, not left to fail later with an error from inside the host.
import { lstat, mkdir, mkdtemp } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export async function privateTempRoot(prefix: string): Promise<string> {
  const parent = process.env.TEST_TMPDIR ?? join(homedir(), ".tmp");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32" && ((await lstat(parent)).mode & 0o022) !== 0) {
    throw new Error(`${parent} is writable by other accounts, so DataConnect refuses state folders below it. Fix it: chmod go-w ${parent}`);
  }
  return mkdtemp(join(parent, prefix)); // created 0700
}
