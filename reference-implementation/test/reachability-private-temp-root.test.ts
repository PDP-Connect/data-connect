// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The reachability tests build their folders under one shared parent (`$HOME/.tmp`). Gozar refuses a
// state folder when any folder above it can be written by other accounts, so that parent must be private
// whichever test file makes it first and whatever the account's umask.
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { privateTempRoot } from "./helpers/private-temp-root.ts";

const mode = async (path: string) => (await lstat(path)).mode & 0o777;

/** A fresh account home, with the group-writable umask some machines have, for the length of one test. */
async function accountWithUmask(t: test.TestContext) {
  const outer = await mkdtemp(join(await realpath(tmpdir()), "ptr-"));
  const saved = { home: process.env.HOME, tmp: process.env.TEST_TMPDIR, umask: process.umask(0o002) };
  process.env.HOME = outer;
  delete process.env.TEST_TMPDIR;
  t.after(async () => {
    process.umask(saved.umask);
    if (saved.home === undefined) delete process.env.HOME; else process.env.HOME = saved.home;
    if (saved.tmp !== undefined) process.env.TEST_TMPDIR = saved.tmp;
    await rm(outer, { recursive: true, force: true });
  });
  return outer;
}

test("the shared parent and each test root are private, even under a group-writable umask", { skip: process.platform === "win32" }, async (t) => {
  const outer = await accountWithUmask(t);
  const first = await privateTempRoot("first-");
  const second = await privateTempRoot("second-");
  assert.notEqual(first, second);
  assert.equal(dirname(first), join(outer, ".tmp"));
  assert.equal(dirname(second), join(outer, ".tmp"));
  for (const path of [join(outer, ".tmp"), first, second]) assert.equal(await mode(path), 0o700, path);
});

test("a shared parent that other accounts can write to is refused by name, not left to fail inside a test", { skip: process.platform === "win32" }, async (t) => {
  const outer = await accountWithUmask(t);
  await mkdir(join(outer, ".tmp"));
  await chmod(join(outer, ".tmp"), 0o775);
  await assert.rejects(privateTempRoot("third-"), (error: Error) => {
    assert.match(error.message, /writable by other accounts/);
    assert.match(error.message, new RegExp(`chmod go-w ${join(outer, ".tmp").replaceAll(".", "\\.")}`));
    return true;
  });
});
