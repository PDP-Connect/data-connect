// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// `scripts/fresh-start.sh` removes this install's remote-access folder with the rest of its data, and
// nothing else. It runs here with HOME and XDG_STATE_HOME pointed at a scratch folder.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { identityOf, remoteHome, remoteAccessPlan, withMoveLock, wipeUnderMoveLocks } from "../server/reachability/socket-home.ts";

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
    const home = await mkdtemp(join(await realpath(tmpdir()), "f-"));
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
  const home = await mkdtemp(join(await realpath(tmpdir()), "l-"));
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

// A home the owner chose by hand may be a folder the app did not create, and the app's entry names are
// generic (`setup`, `identities`), so a reset never removes anything inside it. It names the folder and
// says how to clear it. Default homes keep the full wipe, under their locks.
async function resetScratch(t: test.TestContext) {
  const home = await mkdtemp(join(await realpath(tmpdir()), "o-"));
  t.after(async () => { await chmod(join(home, "Library", "Logs", "dev.dataconnect", "locked"), 0o755).catch(() => undefined); await rm(home, { recursive: true, force: true }); });
  const appSupport = join(home, "Library", "Application Support", "dev.dataconnect");
  const dataDir = join(appSupport, "unified");
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "pdpp.sqlite"), "data");
  await mkdir(join(home, "Library", "Caches", "dev.dataconnect"), { recursive: true });
  await writeFile(join(home, "Library", "Caches", "dev.dataconnect", "c"), "cache");
  await mkdir(join(home, "Library", "Logs", "dev.dataconnect"), { recursive: true });
  await writeFile(join(home, "Library", "Logs", "dev.dataconnect", "app.log"), "log");
  const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ ...process.env, FRESH_START_NO_KILL: "1", HOME: home, USERPROFILE: home, XDG_STATE_HOME: join(home, "s"), ...extra });
  return { appSupport, dataDir, env, home };
}
const put = async (root: string, entries: Record<string, string>) => {
  for (const [name, text] of Object.entries(entries)) {
    await mkdir(join(root, name, ".."), { recursive: true });
    await writeFile(join(root, name), text);
  }
};

test("a home set by hand is never touched: the folder and everything in it stay, and the reset says how to clear it", { skip: process.platform === "win32" }, async (t) => {
  const { dataDir, env, home } = await resetScratch(t);
  const chosen = join(home, "chosen");
  const entries = { "identities/ed25519/key.json": "{}", "embedding-state.json": "{}", "setup/mine.txt": "mine", "notes.txt": "mine", "photos/a.jpg": "jpeg" };
  await put(chosen, entries);
  const { stdout } = await run("bash", [script, "--yes"], { env: env({ PDPP_REACHABILITY_HOME: chosen }) });
  assert.equal(stdout.includes(chosen), true, "the output names the chosen folder");
  assert.match(stdout, /left alone/i);
  assert.match(stdout, /clear it yourself|remove it yourself|delete it yourself/i, "and says how to clear it");
  for (const name of Object.keys(entries)) assert.equal(await exists(join(chosen, name)), true, `${name} is untouched`);
  assert.equal(await exists(dataDir), false, "the rest of the reset still happens");
});

// A hand-set home that sits inside, or equals, or holds another folder the reset wipes (compared on real
// paths) is spared by that wipe too.
const overlaps = [
  { name: "inside the data folder (the earlier version's own place)", place: (r: { dataDir: string }) => join(r.dataDir, "reachability"), spared: "inside" },
  { name: "the same folder as another root", place: (r: { home: string }) => join(r.home, "Library", "Caches", "dev.dataconnect"), spared: "equal" },
  { name: "a folder that holds another root", place: (r: { home: string }) => join(r.home, "Library", "Logs"), spared: "holds" },
  { name: "reached through a link into the data folder", place: (r: { dataDir: string; home: string }) => join(r.home, "alias"), spared: "inside", link: (r: { dataDir: string }) => join(r.dataDir, "reachability") },
] as const;
for (const overlap of overlaps) {
  test(`a home set by hand ${overlap.name} is spared by the wipe of the folder around it`, { skip: process.platform === "win32" }, async (t) => {
    const r = await resetScratch(t);
    const real = "link" in overlap ? overlap.link(r) : overlap.place(r);
    const entries = { "identities/ed25519/key.json": "{}", "embedding-state.json": "{}", "notes.txt": "mine" };
    await put(real, entries);
    if ("link" in overlap) await symlink(real, overlap.place(r));
    const env = r.env({ PDPP_REACHABILITY_HOME: overlap.place(r) });
    if (overlap.spared === "equal" || overlap.spared === "holds") {
      // A root the hand-set home covers is not removed, and the reset says so instead of finishing as if it was.
      const root = overlap.spared === "equal" ? join(r.home, "Library", "Caches", "dev.dataconnect") : join(r.home, "Library", "Logs", "dev.dataconnect");
      await assert.rejects(run("bash", [script, "--yes"], { env }), (error: { stdout?: string }) => {
        assert.equal(error.stdout?.includes(root), true, "names the root that was kept");
        assert.doesNotMatch(error.stdout ?? "", /Done!/);
        return true;
      });
    } else await run("bash", [script, "--yes"], { env });
    for (const name of Object.keys(entries)) assert.equal(await exists(join(real, name)), true, `${name} survives the wipe around it`);
    if (overlap.spared === "inside") {
      assert.equal(await exists(join(r.dataDir, "pdpp.sqlite")), false, "everything else in the data folder is removed");
      assert.equal(await exists(join(r.appSupport, "unified")), true, "only the folders that lead to the hand-set home stay");
    }
    if (overlap.spared === "equal") assert.equal(await exists(join(r.home, "Library", "Caches", "dev.dataconnect", "c")), true, "the whole root is left");
    if (overlap.spared === "holds") assert.equal(await exists(join(r.home, "Library", "Logs", "dev.dataconnect", "app.log")), true, "a root inside the hand-set home is left");
    if (overlap.spared !== "equal") assert.equal(await exists(join(r.home, "Library", "Caches", "dev.dataconnect")), false, "other roots are removed");
  });
}

// A remove that was attempted and failed may have removed part of its tree; "nothing was removed" is
// only for a reset that attempted no remove.
test("a remove that fails part-way reports that it may have removed part of the path, never 'nothing removed'", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const r = await resetScratch(t);
  const logs = join(r.home, "Library", "Logs", "dev.dataconnect");
  await put(logs, { "a.log": "x", "locked/inner.log": "x" });
  await chmod(join(logs, "locked"), 0o555); // inner.log cannot be removed: the remove of `logs` deletes a.log, then fails
  await assert.rejects(run("bash", [script, "--yes"], { env: r.env() }), (error: { code?: number; stderr?: string; stdout?: string }) => {
    const out = `${error.stdout}${error.stderr}`;
    assert.notEqual(error.code, 0);
    assert.match(out, /may have removed part of .*Logs\/dev\.dataconnect/);
    assert.match(out, /stopped part-way/i);
    assert.doesNotMatch(out, /Nothing was removed/);
    return true;
  });
  assert.equal(await exists(join(logs, "a.log")), false, "part of the tree really was removed");
  assert.equal(await exists(join(logs, "locked", "inner.log")), true);
});

// Like the recursive remove it replaced, the reset removes an empty folder it cannot list, and does not stop there.
test("a reset removes an empty folder it cannot list, and goes on to the rest", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const r = await resetScratch(t);
  const logs = join(r.home, "Library", "Logs", "dev.dataconnect");
  await mkdir(join(logs, "unlisted"));
  await chmod(join(logs, "unlisted"), 0o311); // can be entered and changed, not listed
  t.after(async () => { await chmod(join(logs, "unlisted"), 0o755).catch(() => undefined); });
  await run("bash", [script, "--yes"], { env: r.env() });
  assert.equal(await exists(logs), false, "the logs folder, unlistable entry included, is gone");
  assert.equal(await exists(join(r.home, "Library", "Caches", "dev.dataconnect")), false, "and the reset went on to the caches");
});

// The guard compares folders by identity (device and inode), never by their spelling: on a case-insensitive
// volume `Data` and `data` are one folder. These tests do not depend on the volume: `identify` is the one
// seam, and here it says two spellings are one folder, the way such a volume does.
const caseBlind = async (path: string) => ({ id: path.toLowerCase(), isFolder: true });

async function scratch(t: test.TestContext) {
  const base = await mkdtemp(join(await realpath(tmpdir()), "id-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const where = (home: string, extra: Record<string, unknown> = {}) => ({
    env: { PDPP_REACHABILITY_HOME: home, XDG_STATE_HOME: join(base, "s") } as NodeJS.ProcessEnv,
    userHome: join(base, "u"),
    ...extra,
  });
  return { base, where };
}

test("a hand-set home is found by identity, so a different spelling of its folder does not defeat the guard", async (t) => {
  const { base, where } = await scratch(t);
  const real = join(base, "data", "reachability");
  await mkdir(join(real, "identities"), { recursive: true });
  await writeFile(join(real, "identities", "key.json"), "{}");
  await writeFile(join(base, "data", "other.txt"), "x");
  const spelled = join(base, "Data", "Reachability");
  const skipped: string[] = [];
  await wipeUnderMoveLocks(join(base, "data", "unified"), [join(base, "data")], where(spelled, { identify: caseBlind, skipped }));
  assert.equal(await exists(join(real, "identities", "key.json")), true, "the home survives");
  assert.equal(await exists(join(base, "data", "other.txt")), false, "the rest of the root is removed");
  assert.deepEqual(skipped, []);
  const plan = await remoteAccessPlan(join(base, "data", "unified"), where(spelled, { identify: caseBlind }));
  assert.equal(plan.notes.some((note) => note.includes("left alone")), true);
});

test("a root that cannot be checked against the hand-set home is left in place and reported", async (t) => {
  const { base, where } = await scratch(t);
  const home = join(base, "chosen");
  await mkdir(home, { recursive: true });
  await mkdir(join(base, "data"), { recursive: true });
  await writeFile(join(base, "data", "a.txt"), "x");
  await mkdir(join(base, "fine"), { recursive: true });
  await writeFile(join(base, "fine", "b.txt"), "x");
  const identify = async (path: string) => {
    if (path.endsWith("data")) throw Object.assign(new Error("EIO"), { code: "EIO" });
    return { id: path.toLowerCase(), isFolder: true };
  };
  const skipped: string[] = [];
  const removed = await wipeUnderMoveLocks(join(base, "data", "unified"), [join(base, "data"), join(base, "fine")], where(home, { identify, skipped }));
  assert.equal(await exists(join(base, "data", "a.txt")), true, "an unchecked root is not removed");
  assert.equal(await exists(join(base, "fine")), false, "a checked root still is");
  assert.deepEqual(removed, [join(base, "fine")]);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0] ?? "", /data/);
});

test("a hand-set home whose folder changes between the check and the remove is not wiped around", async (t) => {
  const { base, where } = await scratch(t);
  const home = join(base, "chosen");
  await mkdir(home, { recursive: true });
  await mkdir(join(base, "data"), { recursive: true });
  await writeFile(join(base, "data", "a.txt"), "x");
  let calls = 0;
  const identify = async (path: string) => ({ id: path === home ? `home-${calls++ === 0 ? "a" : "b"}` : path.toLowerCase(), isFolder: true });
  const skipped: string[] = [];
  const removed = await wipeUnderMoveLocks(join(base, "data", "unified"), [join(base, "data")], where(home, { identify, skipped }));
  assert.deepEqual(removed, []);
  assert.equal(await exists(join(base, "data", "a.txt")), true);
  assert.equal(skipped.length, 1);
});

for (const place of ["outside", "inside"] as const) {
  test(`a hand-set home that is a link keeps both the link and its target (target ${place} the wiped folder)`, { skip: process.platform === "win32" }, async (t) => {
    const { base, where } = await scratch(t);
    const root = join(base, "root");
    const target = place === "inside" ? join(root, "real") : join(base, "target");
    await mkdir(join(target, "identities"), { recursive: true });
    await writeFile(join(target, "identities", "key.json"), "{}");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "other.txt"), "x");
    const alias = join(root, "alias");
    await symlink(target, alias);
    await wipeUnderMoveLocks(join(root, "unified"), [root], where(alias));
    assert.equal((await lstat(alias).catch(() => null))?.isSymbolicLink(), true, "the link is still there");
    assert.equal(await exists(join(target, "identities", "key.json")), true, "and so is its target");
    assert.equal(await exists(join(root, "other.txt")), false, "everything else in the root is removed");
  });
}

test("on a case-insensitive volume, a different-case spelling of the hand-set home's folder does not defeat the guard", async (t) => {
  const probe = await mkdtemp(join(await realpath(tmpdir()), "cs-"));
  t.after(() => rm(probe, { recursive: true, force: true }));
  await mkdir(join(probe, "Cc"));
  if (!(await exists(join(probe, "cC")))) return t.skip("this volume is case-sensitive");
  const r = await resetScratch(t);
  const real = join(r.dataDir, "reachability");
  await put(real, { "identities/ed25519/key.json": "{}", "notes.txt": "mine" });
  const spelled = join(r.appSupport, "UNIFIED", "REACHABILITY");
  await run("bash", [script, "--yes"], { env: r.env({ PDPP_REACHABILITY_HOME: spelled }) });
  assert.equal(await exists(join(real, "notes.txt")), true);
  assert.equal(await exists(join(r.dataDir, "pdpp.sqlite")), false);
});

// Startup uses the override verbatim. A reset that sees the override set but cannot turn it into an
// existing absolute folder cannot know what it must spare, so it removes nothing and names the setting.
const unusable: Array<[string, (base: string) => Promise<string>, boolean?]> = [
  ["relative", async () => "relative/home"],
  ["absolute but not there", async (base) => join(base, "missing", "home")],
  ["a regular file", async (base) => { const file = join(base, "a-file"); await writeFile(file, "x"); return file; }],
  ["a link to a regular file", async (base) => { const file = join(base, "a-file"); await writeFile(file, "x"); const link = join(base, "a-link"); await symlink(file, link); return link; }, true],
];
for (const [name, make, needsLinks] of unusable) {
  test(`a hand-set home that is ${name} blocks the whole reset: nothing is removed and the setting is named`, { skip: needsLinks && process.platform === "win32" }, async (t) => {
    const { base, where } = await scratch(t);
    const value = await make(base);
    await mkdir(join(base, "data"), { recursive: true });
    await writeFile(join(base, "data", "a.txt"), "x");
    const skipped: string[] = [];
    const removed = await wipeUnderMoveLocks(join(base, "data", "unified"), [join(base, "data")], where(value, { skipped }));
    assert.deepEqual(removed, []);
    assert.equal(await exists(join(base, "data", "a.txt")), true);
    assert.equal(skipped.length, 1);
    assert.match(skipped[0] ?? "", /PDPP_REACHABILITY_HOME/);
    const plan = await remoteAccessPlan(join(base, "data", "unified"), where(value));
    assert.deepEqual(plan.remove, []);
    assert.match(plan.notes.join("\n"), /PDPP_REACHABILITY_HOME/);
    // The command line says the same, with exit code 4 and nothing removed.
    const wipe = fileURLToPath(new URL("../../scripts/fresh-start-wipe.mjs", import.meta.url));
    await assert.rejects(run(process.execPath, [wipe, "wipe", join(base, "data", "unified"), join(base, "data")], { env: { ...process.env, ...where(value).env, HOME: join(base, "u"), USERPROFILE: join(base, "u") } }), (error: { code?: number; stdout?: string }) => {
      assert.equal(error.code, 4);
      assert.match(error.stdout ?? "", /PDPP_REACHABILITY_HOME/);
      return true;
    });
    assert.equal(await exists(join(base, "data", "a.txt")), true);
  });
}

// A blocked check stops the script before it stops the app or lists anything to delete.
test("fresh-start with an unusable hand-set home stops before it stops the app or lists any deletion", { skip: process.platform === "win32" }, async (t) => {
  const r = await resetScratch(t);
  const bin = join(r.home, "bin");
  await mkdir(bin);
  const stopped = join(r.home, "app-stopped");
  await writeFile(join(bin, "pgrep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(join(bin, "killall"), `#!/bin/sh\ntouch '${stopped}'\n`, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { ...r.env({ PDPP_REACHABILITY_HOME: "relative/home" }), PATH: `${bin}:${process.env.PATH}` };
  delete env.FRESH_START_NO_KILL;
  await assert.rejects(run("bash", [script, "--yes"], { env }), (error: { stdout?: string; stderr?: string }) => {
    const out = `${error.stdout}${error.stderr}`;
    assert.match(out, /PDPP_REACHABILITY_HOME/);
    assert.doesNotMatch(out, /will be removed|Stopping DataConnect/);
    return true;
  });
  assert.equal(await exists(stopped), false, "the app was not stopped");
  assert.equal(await exists(join(r.dataDir, "pdpp.sqlite")), true);
});

test("fresh-start with an unusable hand-set home removes nothing and says which setting blocked it", { skip: process.platform === "win32" }, async (t) => {
  const r = await resetScratch(t);
  await assert.rejects(run("bash", [script, "--yes"], { env: r.env({ PDPP_REACHABILITY_HOME: "relative/home" }) }), (error: { stdout?: string; stderr?: string }) => {
    assert.match(`${error.stdout}${error.stderr}`, /PDPP_REACHABILITY_HOME/);
    return true;
  });
  assert.equal(await exists(join(r.dataDir, "pdpp.sqlite")), true);
});

// An identity the platform cannot supply (device or inode 0) is unchecked, never "equal to another zero".
test("a device or inode of 0 is no identity", () => {
  assert.throws(() => identityOf({ dev: 0n, ino: 5n }));
  assert.throws(() => identityOf({ dev: 7n, ino: 0n }));
  assert.equal(identityOf({ dev: 7n, ino: 5n }), "7:5");
  assert.notEqual(identityOf({ dev: 7n, ino: 5n }), identityOf({ dev: 5n, ino: 7n }));
});

// One followed stat answers both "which folder" and "is it a folder": the identity function reports both.
test("whether the hand-set home is a folder comes from the same lookup as its identity", async (t) => {
  const { base, where } = await scratch(t);
  const home = join(base, "chosen");
  await mkdir(home, { recursive: true });
  const looked: string[] = [];
  const identify = async (path: string) => { looked.push(path); return { id: path.toLowerCase(), isFolder: false }; };
  const plan = await remoteAccessPlan(join(base, "data", "unified"), where(home, { identify }));
  assert.equal(plan.blocked, true, "a lookup that says it is no folder blocks the reset");
  assert.equal(looked.filter((path) => path === home).length, 1, "the home is looked up once");
});

test("a hand-set home that holds a whole root: the preview says the root is kept, the reset names it, exits non-zero and never says Done", { skip: process.platform === "win32" }, async (t) => {
  const r = await resetScratch(t);
  const chosen = join(r.home, "Library", "Application Support"); // a parent of the data folder
  await put(chosen, { "notes.txt": "mine" });
  await assert.rejects(run("bash", [script, "--yes"], { env: r.env({ PDPP_REACHABILITY_HOME: chosen }) }), (error: { stdout?: string; stderr?: string }) => {
    const out = error.stdout ?? "";
    const kept = join(r.appSupport);
    assert.match(out, /will be kept/i, "the preview says so");
    assert.equal(out.split("\n").some((line) => line.includes(kept) && line.includes("\u2715")), false, "the preview does not list it as removed");
    assert.equal(out.includes(kept), true);
    assert.doesNotMatch(out, /Done!/);
    return true;
  });
  assert.equal(await exists(join(r.dataDir, "pdpp.sqlite")), true, "the root the home holds is left");
  assert.equal(await exists(join(r.home, "Library", "Caches", "dev.dataconnect")), false, "other roots are removed");
});

test("the reset checks again that the app is stopped right before it wipes, and does not stop it a second time", { skip: process.platform === "win32" }, async (t) => {
  const r = await resetScratch(t);
  const bin = join(r.home, "bin");
  await mkdir(bin);
  const stops = join(r.home, "stops");
  // The app is running before the stop and still running (or started again) after it.
  await writeFile(join(bin, "pgrep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(join(bin, "killall"), `#!/bin/sh\necho stop >> '${stops}'\n`, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { ...r.env(), PATH: `${bin}:${process.env.PATH}` };
  delete env.FRESH_START_NO_KILL;
  await assert.rejects(run("bash", [script, "--yes"], { env }), (error: { stdout?: string; stderr?: string }) => {
    const out = `${error.stdout}${error.stderr}`;
    assert.match(out, /DataConnect is running/);
    assert.doesNotMatch(out, /Done!/);
    return true;
  });
  assert.equal(await exists(join(r.dataDir, "pdpp.sqlite")), true, "nothing was removed");
  assert.equal((await readFile(stops, "utf8")).trim().split("\n").length, 1, "the app was asked to stop once");
});
