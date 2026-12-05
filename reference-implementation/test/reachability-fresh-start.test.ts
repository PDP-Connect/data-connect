// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// `scripts/fresh-start.sh` removes this install's remote-access folder with the rest of its data, and
// nothing else. It runs here with HOME and XDG_STATE_HOME pointed at a scratch folder.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const script = fileURLToPath(new URL("../../scripts/fresh-start.sh", import.meta.url));
const run = promisify(execFile);
const exists = (path: string) => stat(path).then(() => true, () => false);

test("fresh start removes this install's remote access folder, and no other path", { skip: process.platform === "win32" }, async (t) => {
  const home = await mkdtemp(join(await realpath(tmpdir()), "fs-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dataDir = join(home, "Library", "Application Support", "dev.dataconnect", "unified");
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "pdpp.sqlite"), "data");
  const mine = `remote-${createHash("sha256").update(await realpath(dataDir)).digest("hex").slice(0, 8)}`;
  const state = join(home, "state");
  const kept = join(home, "keep");
  await mkdir(kept);
  await writeFile(join(kept, "precious"), "keep");
  // Everything the script may remove, and everything it must not.
  const removed = [join(home, ".dataconnect", mine), join(home, ".dataconnect", `${mine}.incoming-1-ab`), join(state, "dataconnect", mine)];
  const survives = [
    join(home, ".dataconnect", "remote-deadbeef"), // another install's folder
    join(home, ".dataconnect", `${mine}x`), // a different name that starts the same way
    join(state, "dataconnect", "remote-00000000"),
  ];
  for (const folder of [...removed, ...survives]) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "state.json"), "{}");
  }
  await writeFile(join(home, ".dataconnect", "config.json"), "{}");
  await writeFile(join(home, ".dataconnect", `${mine}.lock`), "{}"); // a file, not a folder
  await symlink(kept, join(home, ".dataconnect", `${mine}.incoming-2-cd`)); // a link to another folder
  await run("bash", [script, "--yes"], { env: { ...process.env, FRESH_START_NO_KILL: "1", HOME: home, XDG_STATE_HOME: state } });
  for (const folder of removed) assert.equal(await exists(folder), false, `${folder} should be removed`);
  for (const folder of survives) assert.equal(await exists(folder), true, `${folder} must stay`);
  assert.equal(await exists(join(home, ".dataconnect", "config.json")), true);
  assert.equal(await exists(join(home, ".dataconnect", `${mine}.lock`)), true, "only folders are removed");
  assert.equal(await exists(join(kept, "precious")), true, "a link is never followed");
  assert.deepEqual((await readdir(join(home, ".dataconnect"))).includes(`${mine}.incoming-2-cd`), true, "a link is left in place");
  assert.equal(await exists(dataDir), false, "the data folder itself is removed");
});
