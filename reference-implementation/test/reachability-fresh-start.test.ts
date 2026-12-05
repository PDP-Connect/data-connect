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
import { remoteHome } from "../server/reachability/socket-home.ts";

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
  await writeFile(join(home, ".dataconnect", `${mine}.lock`), "lock"); // the lock file: a plain file
  await writeFile(join(home, ".dataconnect", `${mine}.lock-journal`), "journal");
  await writeFile(join(home, ".dataconnect", `${mine}.lockfile`), "other"); // a different name that starts the same way
  await symlink(kept, join(home, ".dataconnect", `${mine}.incoming-2-cd`)); // a link to another folder
  await run("bash", [script, "--yes"], { env: { ...process.env, FRESH_START_NO_KILL: "1", HOME: home, XDG_STATE_HOME: state } });
  for (const folder of removed) assert.equal(await exists(folder), false, `${folder} should be removed`);
  for (const folder of survives) assert.equal(await exists(folder), true, `${folder} must stay`);
  assert.equal(await exists(join(home, ".dataconnect", "config.json")), true);
  assert.equal(await exists(join(home, ".dataconnect", `${mine}.lock`)), false, "its lock file is removed");
  assert.equal(await exists(join(home, ".dataconnect", `${mine}.lock-journal`)), false, "and the journal beside it");
  assert.equal(await exists(join(home, ".dataconnect", `${mine}.lockfile`)), true, "another file stays");
  assert.equal(await exists(join(kept, "precious")), true, "a link is never followed");
  assert.deepEqual((await readdir(join(home, ".dataconnect"))).includes(`${mine}.incoming-2-cd`), true, "a link is left in place");
  assert.equal(await exists(dataDir), false, "the data folder itself is removed");
});

// The server names the folder from the real path of the data folder; the script must name the same
// one when the data folder is reached through a link, and wherever the state folder is.
for (const xdg of ["set", "unset"] as const) {
  test(`fresh start finds the folder the server names when the data folder is a link, XDG_STATE_HOME ${xdg}`, { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(join(await realpath("/tmp"), "f-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    // The app's data folder as the script reads it, reached through a link to a folder elsewhere.
    const real = join(home, "elsewhere", "dev.dataconnect");
    await mkdir(join(real, "unified"), { recursive: true });
    await mkdir(join(home, "Library", "Application Support"), { recursive: true });
    const linked = join(home, "Library", "Application Support", "dev.dataconnect");
    await symlink(real, linked);
    const viaLink = join(linked, "unified");
    const state = join(home, "s");
    const where = { env: xdg === "set" ? { XDG_STATE_HOME: state } : {}, platform: "linux", userHome: home } as const;
    const named = await remoteHome(viaLink, where);
    assert.equal(named, await remoteHome(join(real, "unified"), where), "a link and its target name one folder");
    await mkdir(named, { recursive: true });
    await writeFile(join(named, "state.json"), "{}");
    const other = join(named, "..", "remote-00000000");
    await mkdir(other);
    const env: NodeJS.ProcessEnv = { ...process.env, FRESH_START_NO_KILL: "1", HOME: home };
    delete env.XDG_STATE_HOME;
    if (xdg === "set") env.XDG_STATE_HOME = state;
    await run("bash", [script, "--yes"], { env });
    assert.equal(await exists(named), false, `${named} should be removed`);
    assert.equal(await exists(other), true, "another install's folder stays");
  });
}
