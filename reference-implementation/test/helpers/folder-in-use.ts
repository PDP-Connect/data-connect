// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// A test's folder that is removed only after everything that still writes in it has closed.
//
// node:test runs `t.after` hooks in the order they were registered, so a hook that removes a folder runs before
// the hook of anything opened in that folder later. A write that lands meanwhile makes the removal fail with
// ENOTEMPTY, or puts the folder back after it. A hook that throws also ends the hooks after it, so a server they
// would have closed keeps the test file running until the runner's idle limit. Close everything through this one hook.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export type FolderInUse = {
  root: string;
  /** Closes something that writes in the folder, before the folder is removed. The last one opened closes first. */
  closeFirst: (close: () => Promise<unknown>) => void;
};

export function folderInUse(t: TestContext, prefix: string): FolderInUse {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const closes: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const close of closes.reverse()) {
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }
    }
    rmSync(root, { force: true, recursive: true });
    if (errors.length > 0) throw errors.length === 1 ? errors[0] : new AggregateError(errors, "closing what the test opened failed");
  });
  return { root, closeFirst: (close) => void closes.push(close) };
}
