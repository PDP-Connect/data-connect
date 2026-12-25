// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/** The folders in a person's home that hold their own DataConnect: settings, browser sign-ins, remote access identity. */
const PERSONAL_FOLDERS = [".dataconnect", ".pdpp", join(".local", "state", "dataconnect")];

export type RealHomeWhere = {
  /** The account's home. `HOME` does not change this default, so a changed `HOME` cannot hide the real one. */
  accountHome?: string;
  env?: NodeJS.ProcessEnv;
  mainScript?: string | undefined;
};

/** For a child of a test that must start without NODE_TEST_CONTEXT, or with only chosen variables. */
const TEST_PROCESS_ENV = "PDPP_TEST_PROCESS";

/** Node's test runner sets NODE_TEST_CONTEXT, and children inherit it; `node some.test.ts` has only its name. */
function isTestProcess(env: NodeJS.ProcessEnv, mainScript: string | undefined): boolean {
  return env.NODE_TEST_CONTEXT !== undefined || env[TEST_PROCESS_ENV] === "1" || /\.test\.[cm]?[jt]sx?$/.test(mainScript ?? "");
}

/** What a child needs in its environment so that it still counts as part of a test. Empty outside a test. */
export function testProcessMark(env: NodeJS.ProcessEnv, mainScript?: string): Record<string, string> {
  return isTestProcess(env, mainScript) ? { [TEST_PROCESS_ENV]: "1" } : {};
}

/** The path with every link in it followed. A last part that does not exist yet is kept, under its resolved parent. */
function followLinks(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
  }
  const parent = followLinks(dirname(path));
  const here = join(parent, basename(path));
  // A link to something that does not exist yet: a write through it lands at its target.
  return lstatSync(here, { throwIfNoEntry: false })?.isSymbolicLink() ? followLinks(resolve(parent, readlinkSync(here))) : here;
}

function holds(folder: string, path: string): boolean {
  const inner = relative(folder, path);
  return inner === "" || !(inner === ".." || inner.startsWith("../") || inner.startsWith("..\\") || isAbsolute(inner));
}

/**
 * Returns `path`. In a test process it first refuses a path inside the person's own DataConnect folders, so
 * that a test without a scratch home fails before it can read, change or delete anything there. Outside a
 * test process it does nothing. Use it wherever a path in the person's home is chosen by default.
 */
export function refuseRealHomeInTests(path: string, where: RealHomeWhere = {}): string {
  if (!isTestProcess(where.env ?? process.env, where.mainScript ?? process.argv[1])) return path;
  const accountHome = where.accountHome ?? userInfo().homedir;
  const chosen = followLinks(resolve(path));
  for (const name of PERSONAL_FOLDERS) {
    if (holds(followLinks(join(accountHome, name)), chosen)) {
      throw new Error(`This test would use ${path}, which is in the real DataConnect folder of the person running it (${join(accountHome, name)}). Set HOME, or PDPP_DATA_DIR, to a scratch folder for this test.`);
    }
  }
  return path;
}
