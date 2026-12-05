// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// `scripts/fresh-start.sh` removes this install's remote-access folder with the rest of its data, and
// nothing else. It runs here with HOME and XDG_STATE_HOME pointed at a scratch folder.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { remoteHome, withMoveLock } from "../server/reachability/socket-home.ts";

const holder = fileURLToPath(new URL("./fixtures/reachability-lock-holder.ts", import.meta.url));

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
  await withMoveLock(join(home, ".dataconnect", mine), async () => undefined); // makes the lock file, as a start does
  await writeFile(join(home, ".dataconnect", `${mine}.lockfile`), "other"); // a different name that starts the same way
  await symlink(kept, join(home, ".dataconnect", `${mine}.incoming-2-cd`)); // a link to another folder
  await run("bash", [script, "--yes"], { env: { ...process.env, FRESH_START_NO_KILL: "1", HOME: home, XDG_STATE_HOME: state } });
  for (const folder of removed) assert.equal(await exists(folder), false, `${folder} should be removed`);
  for (const folder of survives) assert.equal(await exists(folder), true, `${folder} must stay`);
  assert.equal(await exists(join(home, ".dataconnect", "config.json")), true);
  // The lock file is never removed: a process that still has it open would keep its lock on a deleted
  // file while a new start locked a new one.
  assert.equal(await exists(join(home, ".dataconnect", `${mine}.lock`)), true, "its lock file stays");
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

// A reset takes the lock a start holds while it moves the files, so it never wipes under a live move.
async function installWithHeldLock(t: test.TestContext, destinationExists = true) {
  const home = await mkdtemp(join(await realpath("/tmp"), "l-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dataDir = join(home, "Library", "Application Support", "dev.dataconnect", "unified");
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "pdpp.sqlite"), "data");
  const named = join(home, ".dataconnect", `remote-${createHash("sha256").update(await realpath(dataDir)).digest("hex").slice(0, 8)}`);
  // The earlier version's files, under the data folder: what a mover is about to move.
  await mkdir(join(dataDir, "reachability"), { recursive: true });
  await writeFile(join(dataDir, "reachability", "embedding-state.json"), "{}");
  if (destinationExists) {
    await mkdir(named, { recursive: true });
    await writeFile(join(named, "state.json"), "{}");
  }
  const env: NodeJS.ProcessEnv = { ...process.env, FRESH_START_NO_KILL: "1", HOME: home, XDG_STATE_HOME: join(home, "s") };
  const mover = spawn(process.execPath, [holder, named], { env });
  t.after(() => { mover.kill("SIGKILL"); });
  await new Promise<void>((resolve, reject) => {
    mover.stdout.once("data", () => resolve());
    mover.once("exit", () => reject(new Error("the lock holder stopped before it held the lock")));
  });
  const exited = new Promise((resolve) => mover.once("exit", resolve));
  return { dataDir, env, exited, mover, named };
}

test("a reset while a move holds the lock reports busy and wipes nothing; once the mover is gone, it wipes", { skip: process.platform === "win32" }, async (t) => {
  const { dataDir, env, exited, mover, named } = await installWithHeldLock(t);
  await assert.rejects(
    run("bash", [script, "--yes"], { env: { ...env, FRESH_START_LOCK_WAIT_MS: "100" } }),
    (error: { code?: number; stderr?: string; stdout?: string }) => {
      assert.notEqual(error.code, 0);
      assert.match(`${error.stderr}${error.stdout}`, /Another DataConnect process is moving/);
      assert.match(`${error.stdout}`, /Nothing was removed/);
      return true;
    },
  );
  assert.equal(await exists(join(named, "state.json")), true, "the remote access files are untouched");
  assert.equal(await exists(join(dataDir, "pdpp.sqlite")), true, "so is everything else: the reset stops before it removes anything");
  // A mover that is killed frees the lock at once; nothing is left to take over.
  mover.kill("SIGKILL");
  await exited;
  await run("bash", [script, "--yes"], { env });
  assert.equal(await exists(named), false, "the remote access folder is removed");
  assert.equal(await exists(dataDir), false, "and so is the data folder");
  assert.equal(await exists(`${named}.lock`), true, "the lock file stays");
});

test("a reset waits for a move that is still running, then wipes", { skip: process.platform === "win32" }, async (t) => {
  const { dataDir, env, mover, named } = await installWithHeldLock(t);
  let finished = false;
  const reset = run("bash", [script, "--yes"], { env: { ...env, FRESH_START_LOCK_WAIT_MS: "30000" } }).then(() => { finished = true; });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(finished, false, "the reset is waiting");
  assert.equal(await exists(join(named, "state.json")), true, "nothing is wiped under the live move");
  mover.stdin.write("done\n");
  await reset;
  assert.equal(await exists(named), false);
  assert.equal(await exists(dataDir), false);
});

test("a reset while a mover holds the lock before any destination or staging folder exists reports busy and removes nothing", { skip: process.platform === "win32" }, async (t) => {
  const { dataDir, env, mover, named } = await installWithHeldLock(t, false);
  assert.equal(await exists(named), false, "the mover has made no destination folder yet");
  assert.deepEqual((await readdir(join(named, ".."))).filter((name) => !name.startsWith("remote-")), [], "and no staging folder");
  await assert.rejects(
    run("bash", [script, "--yes"], { env: { ...env, FRESH_START_LOCK_WAIT_MS: "100" } }),
    (error: { code?: number; stderr?: string; stdout?: string }) => {
      assert.notEqual(error.code, 0);
      assert.match(`${error.stderr}${error.stdout}`, /Another DataConnect process is moving/);
      return true;
    },
  );
  assert.equal(await exists(join(dataDir, "reachability", "embedding-state.json")), true, "the files the mover is about to move are untouched");
  assert.equal(await exists(join(dataDir, "pdpp.sqlite")), true, "so is the rest of the data folder");
  mover.kill("SIGKILL");
});

// A home the owner chose by hand may be a folder the app did not create, so a reset never removes the
// folder. It removes only the app's own entries inside it (Gozar's state), and leaves everything else.
// A folder with none of those entries is named in the preview and left as it is.
async function handChosen(t: test.TestContext, entries: Record<string, string>) {
  const home = await mkdtemp(join(await realpath("/tmp"), "o-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dataDir = join(home, "Library", "Application Support", "dev.dataconnect", "unified");
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "pdpp.sqlite"), "data");
  const chosen = join(home, "chosen");
  for (const [name, text] of Object.entries(entries)) {
    await mkdir(join(chosen, name, ".."), { recursive: true });
    await writeFile(join(chosen, name), text);
  }
  const env: NodeJS.ProcessEnv = { ...process.env, FRESH_START_NO_KILL: "1", HOME: home, XDG_STATE_HOME: join(home, "s"), PDPP_REACHABILITY_HOME: chosen };
  return { chosen, dataDir, env };
}

test("a home set by hand: only the app's own entries are removed; the folder and anything else stay", { skip: process.platform === "win32" }, async (t) => {
  const { chosen, dataDir, env } = await handChosen(t, {
    "identities/ed25519/key.json": "{}",
    "embedding-state.json": "{}",
    "custody/sealed": "x",
    "setup/ngrok.json": "{}",
    "attached/att_0123456789abcdef/state": "x",
    // Not the app's: next to its entries, and they must survive.
    "notes.txt": "mine",
    "photos/2026/a.jpg": "jpeg",
    "setup-notes.md": "mine",
  });
  const { stdout } = await run("bash", [script, "--yes"], { env });
  assert.equal(stdout.includes(chosen), true, "the output names the chosen folder");
  for (const gone of ["identities", "embedding-state.json", "custody", "setup", "attached"]) {
    assert.equal(await exists(join(chosen, gone)), false, `${gone} is the app's: removed`);
  }
  assert.equal(await exists(chosen), true, "the folder stays");
  for (const kept of ["notes.txt", join("photos", "2026", "a.jpg"), "setup-notes.md"]) {
    assert.equal(await exists(join(chosen, kept)), true, `${kept} is not the app's: it stays`);
  }
  assert.equal(await exists(dataDir), false, "the data folder is removed");
});

test("a home set by hand with none of the app's entries is named and left as it is", { skip: process.platform === "win32" }, async (t) => {
  const { chosen, dataDir, env } = await handChosen(t, { "notes.txt": "mine", "photos/a.jpg": "jpeg" });
  const { stdout } = await run("bash", [script, "--yes"], { env });
  assert.equal(stdout.includes(chosen), true, "the preview names the folder it is leaving");
  assert.match(stdout, /not removed|left as it is/i);
  assert.deepEqual((await readdir(chosen)).sort(), ["notes.txt", "photos"]);
  assert.equal(await exists(dataDir), false);
});

// A file-system error after earlier removals leaves a partial wipe, and says so; no lock means nothing was removed.
test("a failure part-way through a reset says what was removed, and is not reported as nothing removed", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const home = await mkdtemp(join(await realpath("/tmp"), "p-"));
  const logs = join(home, "Library", "Logs");
  t.after(async () => { await chmod(logs, 0o755).catch(() => undefined); await rm(home, { recursive: true, force: true }); });
  const dataDir = join(home, "Library", "Application Support", "dev.dataconnect", "unified");
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "pdpp.sqlite"), "data");
  await mkdir(join(logs, "dev.dataconnect"), { recursive: true });
  await writeFile(join(logs, "dev.dataconnect", "app.log"), "log");
  await chmod(logs, 0o555); // its child cannot be removed: the wipe fails after the data folder is gone
  const env: NodeJS.ProcessEnv = { ...process.env, FRESH_START_NO_KILL: "1", HOME: home, XDG_STATE_HOME: join(home, "s") };
  await assert.rejects(run("bash", [script, "--yes"], { env }), (error: { code?: number; stderr?: string; stdout?: string }) => {
    const out = `${error.stdout}${error.stderr}`;
    assert.notEqual(error.code, 0);
    assert.match(out, /removed .*dev\.dataconnect/, "what was already removed is listed");
    assert.match(out, /stopped part-way/i);
    assert.doesNotMatch(out, /Nothing was removed/);
    return true;
  });
  assert.equal(await exists(dataDir), false, "the earlier removal did happen");
  assert.equal(await exists(join(logs, "dev.dataconnect", "app.log")), true);
});
