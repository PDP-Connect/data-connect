// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Remote access binds two Unix sockets under Gozar's home. A default install must leave room for
// them, and an install that already has an identity must keep it when its folder moves. This file
// needs only Node built-ins, so it runs by itself on the macOS, Linux and Windows CI runners:
// `node --test test/reachability-socket-home.test.ts`.
//
// Nothing here reads or writes a real account folder. Paths for account names are made up and no
// file operation runs on them; real file work happens in a scratch folder the test makes and removes.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { chmod, cp, link, lstat, mkdir, open, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test, { after } from "node:test";
import {
  copyTreeSynced,
  CHOSEN_WAY_FILE,
  identityOf,
  type MoveFiles,
  REACHABILITY_HOME_ENV,
  remoteHome,
  remoteAccessPlan,
  type SettledHome,
  withMoveLock,
  wipeUnderMoveLocks,
  settleDesktopGozarHome as settleWithConflict,
  socketHomeFit,
  socketHomeLimit,
  treeDigest,
} from "../server/reachability/socket-home.ts";

// The app data folder the desktop shell hands to the server: Tauri's app data directory for the
// identifier `dev.dataconnect`, plus `unified` (src-tauri/src/unified.rs UNIFIED_DB_DIRECTORY).
const defaultDataDir = {
  darwin: (home: string) => `${home}/Library/Application Support/dev.dataconnect/unified`,
  linux: (home: string) => `${home}/.local/share/dev.dataconnect/unified`,
  win32: (home: string) => win32.join(home, "AppData", "Roaming", "dev.dataconnect", "unified"),
} as const;

const accounts = [
  { platform: "darwin", home: "/Users/tnunamak" },
  { platform: "darwin", home: "/Users/jane.doe" },
  { platform: "darwin", home: "/Users/Administrator" },
  { platform: "linux", home: "/home/tnunamak" },
  { platform: "linux", home: "/home/jane.doe-contractor" },
  { platform: "win32", home: "C:\\Users\\tnunamak" },
  { platform: "win32", home: "C:\\Users\\Jane Doe" },
] as const;

// Most tests want only where the app starts; `settleWithConflict` also says when two sets exist.
const settleDesktopGozarHome = async (...args: Parameters<typeof settleWithConflict>) => (await settleWithConflict(...args)).home;

// Made-up accounts are nowhere on disk: their paths are taken as written, whatever this system has at `/home` (on macOS and
// Windows it is a real place that resolves elsewhere).
const made = async (path: string) => path;

// Paths in these tests are written with `/`; on Windows `join` makes `\\`.
const posix = (path: string) => path.replaceAll("\\", "/");

// For made-up accounts: no file operation may run, so nothing real can be touched.
const noRemoval: Partial<MoveFiles> = { rm: async () => undefined };

test("the old placement, under the data folder, leaves no room on macOS and Windows", () => {
  for (const { platform, home } of accounts.filter(account => account.platform !== "linux")) {
    const dataDir = defaultDataDir[platform](home);
    assert.equal(socketHomeFit(`${dataDir}/reachability`, platform).fits, false, `${platform} ${home}`);
  }
  // The arithmetic behind it: 59 + len(name) bytes of data folder on macOS, against a 60-byte home.
  assert.equal(Buffer.byteLength(defaultDataDir.darwin("/Users/tnunamak")), 59 + "tnunamak".length);
  assert.equal(socketHomeLimit("darwin"), 60);
});

test("the home fits on every default install and does not depend on the data folder", async () => {
  for (const { platform, home } of accounts) {
    const dataDir = defaultDataDir[platform](home);
    const where = { env: {}, files: noRemoval, platform, realpath: made, userHome: home } as const;
    const chosen = await remoteHome(dataDir, where); // what a start settles on, with nothing saved: nothing here is on disk
    assert.equal(socketHomeFit(chosen, platform).fits, true, `${platform} ${home}: ${chosen}`);
    assert.equal(chosen.startsWith(dataDir), false, "the home is outside the data folder");
    const deeper = await remoteHome(`${dataDir}/${"x".repeat(80)}`, where);
    assert.equal(socketHomeFit(deeper, platform).fits, true);
    assert.notEqual(deeper, chosen, "two data folders of one account keep separate homes");
    assert.equal(await remoteHome(dataDir, where), chosen, "the same data folder gets the same home");
    assert.match(chosen, /remote-[0-9a-f]{8}$/);
  }
});

test("Linux uses the account's state folder when it leaves room to spare, else the home folder", async () => {
  const dataDir = defaultDataDir.linux("/home/tnunamak");
  const where = { env: {}, platform: "linux", realpath: made, userHome: "/home/tnunamak" } as const;
  assert.match(posix(await remoteHome(dataDir, where)), /^\/home\/tnunamak\/\.local\/state\/dataconnect\/remote-[0-9a-f]{8}$/);
  const named = posix(await remoteHome(dataDir, { ...where, env: { XDG_STATE_HOME: "/run/xdg/state" } }));
  assert.match(named, /^\/run\/xdg\/state\/dataconnect\/remote-[0-9a-f]{8}$/);
  // A relative XDG_STATE_HOME is not a valid one; the default applies.
  assert.match(posix(await remoteHome(dataDir, { ...where, env: { XDG_STATE_HOME: "state" } })), /^\/home\/tnunamak\/\.local\/state\//);
  // No room to spare: the same account folder, under `.dataconnect`.
  const long = posix(await remoteHome(dataDir, { ...where, userHome: "/home/jane.doe-contractor" }));
  assert.match(long, /^\/home\/jane\.doe-contractor\/\.dataconnect\/remote-[0-9a-f]{8}$/);
  // macOS and Windows have no state folder to use.
  assert.match(posix(await remoteHome(dataDir, { ...where, platform: "darwin", userHome: "/Users/tnunamak" })), /^\/Users\/tnunamak\/\.dataconnect\/remote-/);
});

test("an owner-chosen home wins, and a home that is still too long is reported by its length", async () => {
  const chosen = await settleDesktopGozarHome("/anywhere", { env: { [REACHABILITY_HOME_ENV]: "/Volumes/short/r" }, files: noRemoval, userHome: "/Users/x" });
  assert.equal(chosen, "/Volumes/short/r");
  const tooLong = `/Users/${"u".repeat(60)}/.dataconnect/remote-0123abcd`;
  const fit = socketHomeFit(tooLong, "darwin");
  assert.deepEqual({ fits: fit.fits, limit: fit.limit, bytes: fit.bytes }, { fits: false, limit: 60, bytes: Buffer.byteLength(tooLong) });
});

// --- An install that already has an identity keeps it -------------------------------------------

// The files Gozar keeps in its home that make up an install's identity and setup.
const saved = {
  "identities/ed25519/key.json": '{"key":"identity-one"}',
  "embedding-state.json": '{"instanceId":"install-one"}',
  "custody/sealed": "sealed-bytes",
  "setup/ngrok.json": '{"provider":"ngrok"}',
} as const;

async function scratch(t: test.TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "sh-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Too long under any system's limit, so the earlier folder always has to move.
  const dataDir = join(root, "x".repeat(70), "unified");
  const legacy = join(dataDir, "reachability");
  for (const [name, text] of Object.entries(saved)) {
    await mkdir(join(legacy, name, ".."), { recursive: true });
    await writeFile(join(legacy, name), text);
  }
  const userHome = join(root, "account");
  await mkdir(userHome);
  return { dataDir, env: {}, legacy, platform: "linux", userHome } as const;
}

async function tree(folder: string, prefix = ""): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.name === ".moved-from.json" || entry.name === ".dataconnect-owner.json" || entry.isSocket()) continue; // the mark is the install's, not the identity
    if (entry.isDirectory()) Object.assign(found, await tree(path, `${prefix}${entry.name}/`));
    else found[`${prefix}${entry.name}`] = await readFile(path, "utf8");
  }
  return found;
}
/** What sits beside the home, apart from the lock file and SQLite's journal for it, which stay by design. */
const beside = async (home: string) =>
  (await readdir(join(home, ".."))).filter((name) => name !== `${basename(home)}.lock` && name !== `${basename(home)}.lock-journal`).sort();
const exists = (path: string) => stat(path).then(() => true, () => false);
const exdev = Object.assign(new Error("cross-device link"), { code: "EXDEV" });
const identity = { ...saved } as Record<string, string>;

/** The folders beside `legacy` that a move took into custody: `<name>.moving-<hex>`. */
const custodyOf = async (legacy: string) =>
  (await readdir(dirname(legacy))).filter((name) => name.startsWith(`${basename(legacy)}.moving-`)).sort().map((name) => join(dirname(legacy), name));
const isCustodyPath = (legacy: string, path: string) => path.startsWith(`${legacy}.moving-`);
/** A rename from the earlier folder (at its path, or in custody) to anywhere but a custody name crosses to another disk, in these tests. */
const crossesDisks = (legacy: string, from: string, to: string) => (from === legacy || isCustodyPath(legacy, from)) && !isCustodyPath(legacy, to);
/** Where the earlier identity is while a move is under way: its own path, or the one folder in custody. */
const earlier = async (legacy: string) => ((await exists(legacy)) ? legacy : ((await custodyOf(legacy))[0] ?? legacy));
/** The one folder in custody beside `legacy`. */
const custodyFolderOf = async (legacy: string) => {
  const found = await custodyOf(legacy);
  assert.equal(found.length, 1, `one folder in custody beside ${legacy}`);
  return found[0] as string;
};

test("an earlier install's state moves to the new home with its identity, on one disk", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const home = await settleDesktopGozarHome(dataDir, where);
  assert.equal(home, await remoteHome(dataDir, where));
  assert.deepEqual(await tree(home), identity);
  assert.equal(await exists(where.legacy), false, "no second copy of the identity is left");
  assert.equal(await settleDesktopGozarHome(dataDir, where), home, "a later start finds the same home");
  assert.deepEqual(await tree(home), identity);
});

test("the same move across disks copies, then removes the old folder and leaves no marker", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const files: Partial<MoveFiles> = { rename: (async (from: string, to: string) => {
    if (crossesDisks(where.legacy, from, to)) throw exdev; // a rename beside the folder stays on its disk
    return rename(from, to);
  }) as MoveFiles["rename"] };
  const home = await settleDesktopGozarHome(dataDir, { ...where, files });
  assert.deepEqual(await tree(home), identity);
  assert.equal(await exists(where.legacy), false);
  assert.equal(await exists(join(home, ".moved-from.json")), false);
  assert.equal(await exists(`${home}.incoming`), false);
});

test("a move stopped while copying leaves the earlier folder whole in custody, and the next start resumes from it", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  const stopped: Partial<MoveFiles> = {
    rename: (async (from: string, to: string) => {
      if (crossesDisks(where.legacy, from, to)) throw exdev; // a rename beside the folder stays on its disk
      return rename(from, to);
    }) as MoveFiles["rename"],
    // A copy that wrote some files, then stopped.
    cp: (async (_from: string, to: string) => {
      await mkdir(join(to, "identities"), { recursive: true });
      await writeFile(join(to, "embedding-state.json"), '{"instanceId":"half"}');
      throw new Error("stopped");
    }) as MoveFiles["cp"],
  };
  await assert.rejects(settleDesktopGozarHome(dataDir, { ...where, files: stopped }), /stopped/);
  assert.equal(await exists(where.legacy), false, "nothing is renamed back");
  assert.deepEqual(await tree(await custodyFolderOf(where.legacy)), identity, "the earlier folder is whole, in custody");
  assert.equal(await exists(target), false, "no new identity was started");
  const crossDisk: Partial<MoveFiles> = { rename: stopped.rename! };
  const home = await settleDesktopGozarHome(dataDir, { ...where, files: crossDisk });
  assert.equal(home, target);
  assert.deepEqual(await tree(home), identity, "the partial copy was discarded, not kept");
  assert.deepEqual(await custodyOf(where.legacy), []);
  assert.equal(await exists(where.legacy), false);
});

test("a removal that stopped after the new folder was in place is reported, and the next start removes the custody folder", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  let stopOnce = true;
  let recordedWhenRemoving: boolean | undefined;
  // Stop at the first removal of the custody folder, which follows the record.
  // The new folder is in use at once; the failed removal is reported, not thrown.
  const stopped = await settleWithConflict(dataDir, { ...where, files: crossDiskFiles(where, { rm: (async (path: string, options?: unknown) => {
    if (isCustodyPath(where.legacy, path) && stopOnce) { stopOnce = false; recordedWhenRemoving = await exists(join(dataDir, "reachability-home.json")); throw new Error("stopped"); }
    return rm(path, options as never);
  }) as MoveFiles["rm"] }) });
  const custody = await custodyFolderOf(where.legacy);
  assert.equal(stopped.home, target);
  assert.equal(stopped.leftover?.path, custody);
  assert.equal(recordedWhenRemoving, true, "the earlier folder is removed only after the home is recorded");
  assert.deepEqual(await tree(target), identity, "the new folder is whole");
  assert.deepEqual(await tree(custody), identity, "the folder in custody is still there");
  assert.equal(await exists(where.legacy), false, "the earlier path is empty");
  const home = await settleDesktopGozarHome(dataDir, { ...where, files: crossDiskFiles(where) });
  assert.equal(home, target);
  assert.deepEqual(await tree(home), identity);
  assert.deepEqual(await custodyOf(where.legacy), [], "one identity, not two");
  assert.equal(await exists(join(home, ".moved-from.json")), false);
});

test("a removal that stopped halfway through the custody folder is reported, and the next start finishes it", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  const stopped = await settleWithConflict(dataDir, { ...where, files: crossDiskFiles(where, { rm: (async (path: string, options?: unknown) => {
    if (isCustodyPath(where.legacy, path)) {
      await rm(join(path, "custody"), { recursive: true, force: true });
      throw new Error("stopped");
    }
    return rm(path, options as never);
  }) as MoveFiles["rm"] }) });
  const custody = await custodyFolderOf(where.legacy);
  assert.equal(stopped.home, target, "the new folder is in use at once");
  assert.equal(stopped.leftover?.path, custody);
  assert.equal(await exists(join(custody, "custody")), false, "the custody folder is partly gone");
  const home = await settleDesktopGozarHome(dataDir, { ...where, files: crossDiskFiles(where) });
  assert.equal(home, target);
  assert.deepEqual(await tree(home), identity, "the new folder had everything");
  assert.deepEqual(await custodyOf(where.legacy), []);
});

test("an unmarked folder at the new home is another identity: the earlier one stays in use and the conflict is reported", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  await mkdir(target, { recursive: true });
  await writeFile(join(target, "embedding-state.json"), '{"instanceId":"other"}');
  const settled = await settleWithConflict(dataDir, where);
  assert.deepEqual(settled, { home: where.legacy, conflict: { kept: where.legacy, other: target } });
  assert.deepEqual(await tree(target), { "embedding-state.json": '{"instanceId":"other"}' }, "not overwritten");
  assert.deepEqual(await tree(where.legacy), identity, "not removed");
  // A marker that names some other earlier folder is the same conflict.
  await writeFile(join(target, ".moved-from.json"), JSON.stringify({ from: "/elsewhere/reachability" }));
  assert.deepEqual((await settleWithConflict(dataDir, where)).conflict, { kept: where.legacy, other: target });
});

// --- Two app starts at once ------------------------------------------------------------------

const here = fileURLToPath(new URL(".", import.meta.url));
const child = join(here, "fixtures", "reachability-move-child.ts");
const run = promisify(execFile);

const sorted = (files: Record<string, string>) => JSON.stringify(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));
const complete = async (folder: string) => {
  try {
    return sorted(await tree(folder)) === sorted(identity);
  } catch {
    return false;
  }
};

async function assertMovedStart({ home, conflict, leftover }: SettledHome, target: string, legacy: string) {
  assert.equal(home, target);
  assert.equal(conflict, undefined);
  // A recorded home is usable while another start holds its cleanup lock.
  if (leftover !== undefined) {
    assert.equal(leftover.path, legacy);
    assert.ok(leftover.why.startsWith(`Another DataConnect process is moving ${basename(target)}.lock.`), leftover.why);
    assert.match(leftover.why, /cleanup was not tried/);
  }
  assert.deepEqual(await tree(home), identity);
}

/**
 * A whole copy of the identity exists: the earlier folder (at its path, or in custody beside it) or the new home.
 * The new home is checked last: it is published before the custody folder goes. The folder can change its name
 * (into custody, back again) between two looks of the sampler, so a miss is looked at again a few times: a copy that
 * is really gone stays gone, one that only moved is found at the next look.
 */
const wholeSomewhere = async (legacy: string, target: string) => {
  for (let look = 0; look < 4; look += 1) {
    if (await complete(legacy)) return true;
    for (const folder of await custodyOf(legacy).catch(() => [] as string[])) if (await complete(folder)) return true;
    if (await complete(target)) return true;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return false;
};

test("two app starts moving at once end with one identity, and the old folder goes only after a complete publish", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  let neverComplete = 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      // At every instant a whole copy of the identity must exist: the old folder, or the new one.
      if (!(await wholeSomewhere(where.legacy, target))) neverComplete += 1;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  })();
  const start = () => run(process.execPath, [child, dataDir, where.userHome], { env: { ...process.env, COPY_PAUSE_MS: "300" } });
  const [first, second] = await Promise.all([start(), start()]).finally(async () => {
    sampling = false;
    await sampler;
  });
  for (const out of [first.stdout, second.stdout]) await assertMovedStart(JSON.parse(out), target, where.legacy);
  assert.equal(neverComplete, 0, "a moment with no complete copy of the identity");
  assert.equal(await exists(where.legacy), false, "one identity, not two");
  assert.deepEqual(await custodyOf(where.legacy), [], "the custody folder is removed once the move is recorded");
  assert.deepEqual((await beside(target)), [basename(target)], "no stage or marker left");
  assert.equal(await exists(join(target, ".moved-from.json")), false);
});

// A real start of the app (a child process), and a way to stop it while it holds the lock.
type StartResult = { code: number | null; signal: NodeJS.Signals | null; out: string; err: string };
type Start = { done: Promise<StartResult>; copying: Promise<void>; kill: () => void };
const everyStart = new Set<{ kill: () => void }>();
// Whatever a failed test leaves running would hold the test process open, so stop it all at the end.
after(() => { for (const start of everyStart) start.kill(); });
function startMove(dataDir: string, userHome: string, env: Record<string, string> = {}): Start {
  const proc = spawn(process.execPath, [child, dataDir, userHome], { env: { ...process.env, ...env } });
  everyStart.add({ kill: () => { proc.kill("SIGKILL"); } });
  let out = "";
  let err = "";
  let copyingSeen: () => void;
  const copying = new Promise<void>((resolve) => { copyingSeen = resolve; });
  proc.stdout.on("data", (chunk) => { out += chunk; });
  proc.stderr.on("data", (chunk) => { err += chunk; if (err.includes("copying")) copyingSeen(); });
  const done = new Promise<StartResult>((resolve) => proc.once("close", (code, signal) => resolve({ code, signal, out, err })));
  return { done, copying, kill: () => proc.kill("SIGKILL") };
}
const settledHome = (result: { out: string }) => JSON.parse(result.out.trim().split("\n").at(-1)!) as SettledHome;

test("a mover killed while it holds the lock leaves nothing to clean up: the next start moves at once", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  const first = startMove(dataDir, where.userHome, { COPY_PAUSE_MS: "600000" });
  await first.copying;
  first.kill();
  await first.done;
  assert.equal(await exists(where.legacy), false, "the earlier folder is in custody, not at its path");
  assert.deepEqual(await tree(await custodyFolderOf(where.legacy)), identity, "the folder in custody is whole");
  assert.equal((await readdir(join(target, ".."))).some((name) => name.includes(".incoming-")), true, "the killed start left its stage");
  const started = Date.now();
  const second = await startMove(dataDir, where.userHome).done;
  assert.equal(second.code, 0, second.err);
  assert.deepEqual(settledHome(second), { home: target });
  assert.equal(Date.now() - started < 4000, true, "no waiting for a lock to age");
  assert.deepEqual(await tree(target), identity);
  assert.equal(await exists(where.legacy), false);
  assert.deepEqual((await beside(target)), [basename(target)], "no stage or marker left");
});

test("a start waits while a running mover holds the lock, and takes over the moment that mover is killed", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  const holder = startMove(dataDir, where.userHome, { COPY_PAUSE_MS: "600000" });
  await holder.copying;
  const waiter = startMove(dataDir, where.userHome);
  let finished = false;
  void waiter.done.then(() => { finished = true; });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(finished, false, "the second start is waiting, not moving");
  assert.deepEqual(await tree(await earlier(where.legacy)), identity);
  assert.equal(await exists(target), false);
  holder.kill();
  const result = await waiter.done;
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(settledHome(result), { home: target });
  assert.deepEqual(await tree(target), identity);
  assert.equal(await exists(where.legacy), false);
});

test("a start that cannot get the lock in time fails with an error and changes nothing", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  const holder = startMove(dataDir, where.userHome, { COPY_PAUSE_MS: "600000" });
  try {
    await holder.copying;
    await assert.rejects(settleWithConflict(dataDir, { ...where, lockWaitMs: 150 }), /Another DataConnect process is moving/);
    assert.deepEqual(await tree(await earlier(where.legacy)), identity);
    assert.equal(await exists(target), false);
  } finally {
    // Windows cannot remove a folder a running process holds open, so the holder must be gone before cleanup.
    holder.kill();
    await holder.done;
  }
});

test("a start uses the recorded identity while the mover finishes cleanup", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  let signalRemoving!: () => void;
  let resumeCleanup!: () => void;
  const removing = new Promise<void>((resolve) => { signalRemoving = resolve; });
  const cleanupResumed = new Promise<void>((resolve) => { resumeCleanup = resolve; });
  const files = crossDiskFiles(where, { rm: async (path, options) => {
    if (typeof path === "string" && isCustodyPath(where.legacy, path)) {
      signalRemoving();
      await cleanupResumed;
    }
    await rm(path, options);
  } });
  const mover = settleWithConflict(dataDir, { ...where, files });
  let moved: SettledHome;
  try {
    await Promise.race([removing, mover.then(() => assert.fail("the mover never reached custody removal"))]);
    const reader = await startMove(dataDir, where.userHome).done;
    assert.equal(reader.code, 0, reader.err);
    const observed = settledHome(reader);
    assert.ok(observed.leftover, "the reader reported that cleanup was deferred");
    await assertMovedStart(observed, target, where.legacy);
    assert.deepEqual(await tree(await custodyFolderOf(where.legacy)), identity);
    assert.equal(await exists(join(target, MARKER_FILE)), true);
  } finally {
    resumeCleanup();
    moved = await mover;
  }
  assert.deepEqual(moved, { home: target });
  await withMoveLock(target, async () => undefined, 0);
  assert.equal(await exists(where.legacy), false);
  assert.deepEqual(await custodyOf(where.legacy), []);
  assert.equal(await exists(join(target, MARKER_FILE)), false);
  assert.deepEqual(await beside(target), [basename(target)]);
  const last = await startMove(dataDir, where.userHome).done;
  assert.equal(last.code, 0, last.err);
  assert.deepEqual(settledHome(last), { home: target });
  assert.deepEqual(await tree(target), identity);
});

// Many starts at once, some killed at random moments while they hold or wait for the lock. Whatever
// the order, a whole copy exists at every instant, and the starts that live all end at one home.
test("starts racing with kills at random moments never lose or split the identity", async (t) => {
  for (let round = 0; round < 3; round += 1) {
    const { dataDir, ...where } = await scratch(t);
    const target = await remoteHome(dataDir, where);
    let neverComplete = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        if (!(await wholeSomewhere(where.legacy, target))) neverComplete += 1;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    })();
    try {
      const starts = Array.from({ length: 6 }, () => startMove(dataDir, where.userHome, { COPY_PAUSE_MS: "120" }));
      // Kill two of them after 20 to 260 ms: some while waiting, some while copying.
      starts[1]?.kill();
      await new Promise((resolve) => setTimeout(resolve, 20 + round * 80));
      starts[4]?.kill();
      const results = await Promise.all(starts.map((start) => start.done));
      for (const [index, result] of results.entries()) {
        if ((index === 1 || index === 4) && result.signal === "SIGKILL") continue;
        assert.equal(result.code, 0, `round ${round} start ${index}: ${result.err}`);
        await assertMovedStart(settledHome(result), target, where.legacy);
      }
      // A final start, after the dust settles, finds one finished move.
      const last = await startMove(dataDir, where.userHome).done;
      assert.equal(last.code, 0, last.err);
      assert.deepEqual(settledHome(last), { home: target });
    } finally {
      sampling = false;
      await sampler;
    }
    assert.equal(neverComplete, 0, `round ${round}: a moment with no complete copy of the identity`);
    assert.deepEqual(await tree(target), identity);
    assert.equal(await exists(where.legacy), false, "one identity, not two");
    assert.deepEqual(await custodyOf(where.legacy), []);
    assert.equal(await exists(join(target, MARKER_FILE)), false);
    assert.deepEqual((await beside(target)), [basename(target)]);
  }
});

const crossDiskFiles = (where: { legacy: string }, extra: Partial<MoveFiles> = {}): Partial<MoveFiles> => ({
  rename: (async (from: string, to: string) => {
    if (crossesDisks(where.legacy, from, to)) throw exdev; // a rename beside the folder stays on its disk
    return rename(from, to);
  }) as MoveFiles["rename"],
  ...extra,
});

test("a folder with files that appears at the new home just before the move publishes is never replaced: the start is refused and both are left as they are", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  // The marker is written after the copy is checked and just before the publish.
  const files = crossDiskFiles(where, {
    writeFile: (async (path: string, data: string, options: never) => {
      await writeFile(path, data, options);
      await mkdir(target, { recursive: true });
      await writeFile(join(target, "embedding-state.json"), '{"instanceId":"other"}');
    }) as MoveFiles["writeFile"],
  });
  await assert.rejects(settleWithConflict(dataDir, { ...where, files }), refused(/cannot prove/));
  assert.deepEqual(await tree(await custodyFolderOf(where.legacy)), identity, "the earlier folder is untouched, in custody");
  assert.deepEqual(await tree(target), { "embedding-state.json": '{"instanceId":"other"}' }, "the other folder is untouched");
  assert.deepEqual((await readdir(join(target, ".."))).some((name) => name.includes(".incoming-")), false, "the copy was discarded");
  assert.equal(await exists(join(dataDir, RECORD)), false);
});

test("an empty folder at the new home does not block the move", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  await mkdir(target, { recursive: true });
  for (const files of [{}, crossDiskFiles(where)]) {
    const settled = await settleWithConflict(dataDir, { ...where, files });
    assert.deepEqual(settled, { home: target });
    assert.deepEqual(await tree(target), identity);
    assert.equal(await exists(where.legacy), false);
    // Put the earlier folder back for the second round.
    for (const [name, text] of Object.entries(saved)) {
      await mkdir(join(where.legacy, name, ".."), { recursive: true });
      await writeFile(join(where.legacy, name), text);
    }
    await rm(target, { recursive: true });
    await rm(join(dataDir, "reachability-home.json")); // a new start: the first move was recorded
    await mkdir(target);
  }
});

// Gozar binds its sockets inside its home, and a stopped app leaves them behind. The earlier folder's
// path is too long to bind in (that is why it moves), so a child process binds each socket from
// inside the folder by a relative name, then is killed; the socket file stays.
async function leaveStaleSocket(folder: string, name: string) {
  await mkdir(folder, { recursive: true });
  const proc = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(name)}, () => console.log("up"))`], { cwd: folder });
  await new Promise<void>((resolve, reject) => {
    proc.stdout.once("data", () => resolve());
    proc.once("error", reject);
    proc.once("exit", () => reject(new Error("the socket process stopped before it bound")));
  });
  const stopped = new Promise((resolve) => proc.once("exit", resolve));
  proc.kill("SIGKILL");
  await stopped;
  assert.equal((await stat(join(folder, name))).isSocket(), true, "a stale socket file is left");
}

for (const crossDisk of [false, true]) {
  test(`a stale socket in the earlier folder does not stop the move (${crossDisk ? "across disks" : "on one disk"})`, { skip: process.platform === "win32" }, async (t) => {
    const { dataDir, ...where } = await scratch(t);
    const target = await remoteHome(dataDir, where);
    await leaveStaleSocket(where.legacy, "resolver-0123456789ab.sock");
    await leaveStaleSocket(join(where.legacy, "attached", "att_0123456789abcdef"), "control.sock");
    const settled = await settleWithConflict(dataDir, crossDisk ? { ...where, files: crossDiskFiles(where) } : where);
    assert.deepEqual(settled, { home: target });
    assert.deepEqual(await tree(target), identity, "every file moved; the sockets hold no state");
    assert.equal(await exists(where.legacy), false, "one identity, not two");
  });
}

test("an empty earlier folder holds no identity: with the real one at the new home, nothing conflicts", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  assert.deepEqual(await settleWithConflict(dataDir, where), { home: target });
  // Something recreates the empty folder after the move finished.
  await mkdir(where.legacy, { recursive: true });
  for (const settled of [await settleWithConflict(dataDir, where), await settleWithConflict(dataDir, { ...where, files: crossDiskFiles(where) })]) {
    assert.deepEqual(settled, { home: target });
  }
  assert.deepEqual(await tree(target), identity, "the identity is untouched");
  // With nothing at the new home either, the empty folder is not worth keeping a long path for. The new
  // home was recorded, so its absence is refused until the owner deletes the record.
  await rm(target, { recursive: true });
  await assert.rejects(settleWithConflict(dataDir, where), { code: "reachability_home_unusable" });
  await rm(join(dataDir, "reachability-home.json"));
  assert.deepEqual(await settleWithConflict(dataDir, where), { home: target });
});

test("a folder at the new home that holds exactly the earlier files is another identity: identical bytes are not ownership", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  for (const [name, text] of Object.entries(saved)) {
    await mkdir(join(target, name, ".."), { recursive: true });
    await writeFile(join(target, name), text);
  }
  for (const files of [{}, crossDiskFiles(where)]) {
    const settled = await settleWithConflict(dataDir, { ...where, files });
    assert.deepEqual(settled, { home: where.legacy, conflict: { kept: where.legacy, other: target } });
    assert.deepEqual(await tree(where.legacy), identity, "the earlier folder is whole, where it was");
    assert.deepEqual(await tree(target), identity, "the folder at the new home is untouched");
    assert.deepEqual(await custodyOf(where.legacy), []);
  }
});

test("state saved under the data folder by an earlier version stays there when the path fits", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "s-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = join(root, "reachability");
  await mkdir(legacy);
  await writeFile(join(legacy, "embedding-state.json"), "{}");
  const where = { env: {}, platform: "linux", userHome: join(root, "account") } as const;
  if (!socketHomeFit(legacy, "linux").fits) return t.skip("this scratch folder is too long to fit");
  assert.equal(await settleDesktopGozarHome(root, where), legacy);
  assert.deepEqual(await readdir(legacy), ["embedding-state.json"]);
});

// The kernel decides. On this machine, in a scratch account folder (never the real home), bind both
// sockets Gozar makes (`<home>/resolver-<12 hex>.sock` and `<home>/attached/att_<16 hex>/control.sock`)
// under the home chosen for a default install, and show the kernel refuses the same sockets under the
// old placement inside the data folder. The scratch folder is under `/tmp` so its own path is short,
// like a short account name; not on Windows, where Node reads a path given to `listen` as a pipe name.
test("the kernel binds both Gozar sockets at the chosen home and refuses them at the old placement", { skip: process.platform === "win32" }, async (t) => {
  const platform = process.platform as keyof typeof defaultDataDir;
  const account = await mkdtemp(join(await realpath("/tmp"), "dc-"));
  t.after(() => rm(account, { recursive: true, force: true }));
  const bind = (folder: string) => async () => {
    const control = join(folder, "attached", "att_0123456789abcdef");
    await mkdir(control, { recursive: true });
    for (const path of [join(folder, "resolver-0123456789ab.sock"), join(control, "control.sock")]) {
      await new Promise<void>((resolve, reject) => {
        const server = net.createServer();
        server.once("error", reject);
        server.listen(path, () => server.close(() => resolve()));
      });
    }
  };
  const dataDir = defaultDataDir[platform](account);
  await mkdir(dataDir, { recursive: true }); // the record of the home is kept in it
  const home = await settleDesktopGozarHome(dataDir, { env: {}, userHome: account });
  assert.equal(socketHomeFit(home).fits, true, home);
  await assert.doesNotReject(bind(home)());
  // The old placement, where it is over the limit (macOS: always; a short Linux scratch folder may fit).
  const old = join(dataDir, "reachability");
  if (!socketHomeFit(old).fits) await assert.rejects(bind(old)(), "the old placement is too long for a socket");
});

// The destination counts as a copy only when it is a real folder. A link at the destination leads
// somewhere else (even back to the earlier folder, where every digest matches), so it is a conflict.
for (const kind of ["a link back to the earlier folder", "a link to an identical copy", "a regular file"] as const) {
  test(`${kind} at the new home is a conflict: the earlier identity is kept and nothing is removed`, { skip: process.platform === "win32" && kind !== "a regular file" }, async (t) => {
    const { dataDir, ...where } = await scratch(t);
    const target = await remoteHome(dataDir, where);
    await mkdir(join(target, ".."), { recursive: true });
    if (kind === "a link back to the earlier folder") await symlink(where.legacy, target);
    else if (kind === "a regular file") await writeFile(target, "not a folder");
    else {
      const copy = `${target}-copy`;
      await cp(where.legacy, copy, { recursive: true });
      await symlink(copy, target);
    }
    const settled = await settleWithConflict(dataDir, where);
    assert.deepEqual(settled, { home: where.legacy, conflict: { kept: where.legacy, other: target } });
    assert.deepEqual(await tree(where.legacy), identity, "the earlier folder is whole");
    if (kind === "a link to an identical copy") assert.deepEqual(await tree(`${target}-copy`), identity, "the copy is untouched");
  });
}

// Reset refuses a relative override; startup must refuse it the same way, not use it from whatever the
// working folder is.
test("startup refuses a relative PDPP_REACHABILITY_HOME with the message the reset gives", async () => {
  await assert.rejects(
    settleWithConflict("/anywhere", { env: { [REACHABILITY_HOME_ENV]: "relative/home" }, files: noRemoval, userHome: "/Users/x" }),
    (error: Error & { code?: string }) => {
      assert.match(error.message, /^PDPP_REACHABILITY_HOME is set \(relative\/home\) but is not an absolute path\b/);
      assert.equal(error.code, "reachability_home_unusable");
      return true;
    },
  );
});

// Something outside the app's lock can replace the destination after it was verified. The earlier
// folder (the only real identity if the replacement is not the verified copy) is then kept.
// `swap` puts a different folder with identical files and marker in the same place: only its
// device and inode tell it apart, which is what the check right before the delete compares.
async function swapForCopy(target: string) {
  await rename(target, `${target}-swapped-out`);
  await cp(`${target}-swapped-out`, target, { recursive: true });
}

test("a destination swapped after the copy was published is not adopted: both folders are left as they are (across disks)", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  const files: Partial<MoveFiles> = { rename: (async (from: string, to: string) => {
    if (crossesDisks(where.legacy, from, to)) throw exdev; // a rename beside the folder stays on its disk
    await rename(from, to);
    if (to === target) await swapForCopy(target);
  }) as MoveFiles["rename"] };
  await assert.rejects(settleWithConflict(dataDir, { ...where, files }), refused(/cannot prove/));
  assert.deepEqual(await tree(await custodyFolderOf(where.legacy)), identity, "the earlier folder is whole, in custody");
  assert.equal(await exists(join(dataDir, RECORD)), false);
});

test("a destination swapped during the final marker read is not adopted: both folders are left as they are (across disks)", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  const files: Partial<MoveFiles> = {
    rename: (async (from: string, to: string) => {
      if (crossesDisks(where.legacy, from, to)) throw exdev; // a rename beside the folder stays on its disk
      return rename(from, to);
    }) as MoveFiles["rename"],
    readFile: (async (path: string, ...rest: unknown[]) => {
      const text = await (readFile as (...args: unknown[]) => Promise<string>)(path, ...rest);
      if (path === join(target, ".moved-from.json")) await swapForCopy(target);
      return text;
    }) as MoveFiles["readFile"],
  };
  await assert.rejects(settleWithConflict(dataDir, { ...where, files }), refused(/cannot prove/));
  assert.deepEqual(await tree(await custodyFolderOf(where.legacy)), identity, "the earlier folder is whole, in custody");
});

// --- Which home an install keeps, whatever the settings are today ---------------------------------

async function bare(t: test.TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "bare-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data", "unified"); // no earlier folder under it
  await mkdir(dataDir, { recursive: true });
  const userHome = join(root, "account");
  await mkdir(userHome);
  return { dataDir, root, where: { env: { XDG_STATE_HOME: join(root, "s") }, platform: "linux", userHome } as const };
}

// Where the default points depends on the state folder setting and the account's name, so each test
// puts the identity at whichever of the two places is NOT the default today.
async function places(dataDir: string, where: { env: { XDG_STATE_HOME: string }; platform: "linux"; userHome: string }) {
  const dot = await remoteHome(dataDir, { ...where, platform: "darwin" });
  const state = join(where.env.XDG_STATE_HOME, "dataconnect", basename(dot));
  const preferred = await remoteHome(dataDir, where);
  assert.ok(preferred === dot || preferred === state, "the default is one of the two places");
  return { dot, state, preferred, other: preferred === dot ? state : dot };
}

test("an identity saved at the other place is kept when the default is somewhere else today", async (t) => {
  const { dataDir, where } = await bare(t);
  const { other, preferred } = await places(dataDir, where);
  await mkdir(other, { recursive: true });
  await writeFile(join(other, "embedding-state.json"), '{"instanceId":"install-one"}');
  assert.deepEqual(await settleWithConflict(dataDir, where), { home: other }, "the home that holds the identity, not an empty one that would start a second");
  assert.equal(await exists(preferred), false, "no second identity is started");
});

test("an identity at both places is a conflict, and nothing is removed", async (t) => {
  const { dataDir, where } = await bare(t);
  const { other, preferred } = await places(dataDir, where);
  for (const folder of [other, preferred]) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "embedding-state.json"), `{"at":"${basename(join(folder, ".."))}"}`);
  }
  assert.deepEqual(await settleWithConflict(dataDir, where), { home: preferred, conflict: { kept: preferred, other } });
  assert.equal(await exists(join(other, "embedding-state.json")), true);
  assert.equal(await exists(join(preferred, "embedding-state.json")), true);
});

test("a data folder that is gone is named by where it would really be: a link above it does not make a second home", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "ln-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "real"));
  await mkdir(join(root, "account"));
  await symlink(join(root, "real"), join(root, "link"));
  const where = { env: { XDG_STATE_HOME: join(root, "s") }, platform: "linux", userHome: join(root, "account") } as const;
  // Neither folder exists: only the spelling of the part that does exist differs.
  const viaLink = await remoteHome(join(root, "link", "data", "unified"), where);
  const real = await remoteHome(join(root, "real", "data", "unified"), where);
  assert.equal(viaLink, real);
});

test("when the state folder does not fit but the account's does, or the reverse, the one that fits is used", async () => {
  const account = `/h${"u".repeat(38)}`; // its home is 69 bytes: over the 64 a Linux home may have
  const stateFolder = `/x${"s".repeat(30)}`; // its home is 60 bytes: fits, with no spare room
  const home = await remoteHome("/data/unified", { env: { XDG_STATE_HOME: stateFolder }, platform: "linux", realpath: made, userHome: account });
  assert.equal(posix(home).startsWith(`${stateFolder}/dataconnect/`), true, home);
});

// --- The home is recorded where the app always looks first ---------------------------------------
//
// Which candidate place is the default depends on settings that can change between starts (the state
// folder variable, the account's name). The data folder holds a record of where the home is, and the
// candidate places are only looked at when nothing is recorded.

const RECORD = "reachability-home.json";
const refused = (pattern: RegExp) => (error: Error & { code?: string }) => {
  assert.equal(error.code, "reachability_home_unusable");
  assert.match(error.message, pattern);
  return true;
};

/** The state-folder place for a given state folder: the same name as the account's own place. */
const stateAt = async (dataDir: string, where: Awaited<ReturnType<typeof bare>>["where"], xdg: string) =>
  join(xdg, "dataconnect", basename(await remoteHome(dataDir, { ...where, platform: "darwin" })));

test("the home an install settled on is recorded in its data folder and used when the state folder setting changes", async (t) => {
  const { dataDir, root, where } = await bare(t);
  const first = await stateAt(dataDir, where, join(root, "s"));
  await mkdir(first, { recursive: true });
  await writeFile(join(first, "embedding-state.json"), '{"instanceId":"install-one"}');
  assert.deepEqual(await settleWithConflict(dataDir, where), { home: first });
  assert.equal(JSON.parse(await readFile(join(dataDir, RECORD), "utf8")).home, first, "the record names it");
  // The owner points the state folder somewhere else: the identity is outside both of today's places.
  const moved = { ...where, env: { XDG_STATE_HOME: join(root, "s2") } };
  assert.deepEqual(await settleWithConflict(dataDir, moved), { home: first }, "the same identity, not a second one");
  assert.deepEqual(await tree(first), { "embedding-state.json": '{"instanceId":"install-one"}' });
});

test("a recorded home that is gone is refused with what to do; nothing new is started", async (t) => {
  const { dataDir, root, where } = await bare(t);
  const first = await stateAt(dataDir, where, join(root, "s"));
  await mkdir(first, { recursive: true });
  await writeFile(join(first, "embedding-state.json"), "{}");
  await settleWithConflict(dataDir, where);
  await rm(first, { recursive: true });
  const moved = { ...where, env: { XDG_STATE_HOME: join(root, "s2") } };
  await assert.rejects(settleWithConflict(dataDir, moved), refused(new RegExp(`${first.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*${RECORD}`)));
  assert.equal(await exists(await remoteHome(dataDir, moved)), false, "no new identity was started at today's default");
});

test("a record that cannot be read or does not name an absolute folder is refused, never ignored", async (t) => {
  const { dataDir, where } = await bare(t);
  for (const text of ["{not json", JSON.stringify({ home: "relative/place" }), JSON.stringify({})]) {
    await writeFile(join(dataDir, RECORD), text);
    await assert.rejects(settleWithConflict(dataDir, where), refused(new RegExp(RECORD)));
  }
});

test("a first start makes the home and records it, so a later start that finds it gone is refused", async (t) => {
  const { dataDir, where } = await bare(t);
  const { home } = await settleWithConflict(dataDir, where);
  assert.equal(await exists(home), true, "the home exists once it is recorded");
  assert.equal(JSON.parse(await readFile(join(dataDir, RECORD), "utf8")).home, home);
  await rm(home, { recursive: true });
  await assert.rejects(settleWithConflict(dataDir, where), refused(/deleted|gone|missing/i));
});

test("a place that cannot be used (a loop, a stray file) does not stop a valid place from winning, and is never removed", { skip: process.platform === "win32" }, async (t) => { // a link needs a privilege on Windows
  const { dataDir, root, where } = await bare(t);
  // The account's own place is behind a link that loops: looking at it fails with ELOOP.
  await symlink(join(where.userHome, ".dataconnect"), join(where.userHome, ".dataconnect"));
  const settled = await settleWithConflict(dataDir, where);
  assert.equal(settled.home, await stateAt(dataDir, where, join(root, "s")));
  assert.equal(settled.conflict, undefined);
});

test("a stray file at one place does not hide the identity at the other", async (t) => {
  const { dataDir, root, where } = await bare(t);
  const dot = await remoteHome(dataDir, { ...where, platform: "darwin" });
  const state = await stateAt(dataDir, where, join(root, "s"));
  await mkdir(join(dot, ".."), { recursive: true });
  await writeFile(dot, "a stray file");
  await mkdir(state, { recursive: true });
  await writeFile(join(state, "embedding-state.json"), '{"instanceId":"real"}');
  assert.deepEqual(await settleWithConflict(dataDir, where), { home: state });
  assert.equal(await readFile(dot, "utf8"), "a stray file", "the stray file is left alone");
});

test("when no place can be used the start is refused with what to do", async (t) => {
  const { dataDir, root, where } = await bare(t);
  const dot = await remoteHome(dataDir, { ...where, platform: "darwin" });
  const state = await stateAt(dataDir, where, join(root, "s"));
  for (const place of [dot, state]) { await mkdir(join(place, ".."), { recursive: true }); await writeFile(place, "in the way"); }
  await assert.rejects(settleWithConflict(dataDir, where), refused(/PDPP_REACHABILITY_HOME/));
});

test("a relative data folder names the same home as the same folder written in full", async (t) => {
  const { where } = await bare(t);
  const relative = join("not-here", "data", "unified");
  assert.equal(await remoteHome(relative, where), await remoteHome(join(process.cwd(), relative), where));
});

test("a reset removes the recorded home too, even when it is outside both of today's places", async (t) => {
  const { dataDir, root, where } = await bare(t);
  const first = await stateAt(dataDir, where, join(root, "s"));
  await mkdir(first, { recursive: true });
  await writeFile(join(first, "embedding-state.json"), "{}");
  await settleWithConflict(dataDir, where);
  const moved = { ...where, env: { XDG_STATE_HOME: join(root, "s2") } };
  assert.equal((await remoteAccessPlan(dataDir, moved)).remove.includes(first), true);
});

// --- A reset removes only what this install made --------------------------------------------------
//
// The record is a file in the data folder: it can be wrong or edited, and a reset removes the home it
// names with everything in it. So the home is removed only when its mark holds the id the record holds.

const MARK = ".dataconnect-owner.json";
const asRoot = process.getuid?.() === 0;
/** macOS refuses to rename a folder its owner cannot write to, even inside one parent; Linux allows it. Found by trying it in a scratch folder. */
const renameNeedsWriteAccess = (() => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "rn-"));
  try {
    mkdirSync(join(root, "a"), { mode: 0o500 });
    chmodSync(join(root, "a"), 0o500);
    renameSync(join(root, "a"), join(root, "b"));
    return false;
  } catch { return true; } finally { rmSync(root, { recursive: true, force: true }); }
})();

/** An install whose home is outside both of today's places, settled and recorded. */
async function recordedInstall(t: test.TestContext) {
  const { dataDir, root, where } = await bare(t);
  const home = await stateAt(dataDir, where, join(root, "s"));
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "embedding-state.json"), '{"instanceId":"install-one"}');
  await settleWithConflict(dataDir, where);
  const moved = { ...where, env: { XDG_STATE_HOME: join(root, "s2") } };
  const record = JSON.parse(await readFile(join(dataDir, RECORD), "utf8")) as { home: string; id: string };
  const point = (home: string, id = record.id) => writeFile(join(dataDir, RECORD), JSON.stringify({ version: 1, home, id }));
  return { dataDir, home, moved, point, record, root, where };
}

test("a home is marked with the id its record holds when it is recorded", async (t) => {
  const { home, record } = await recordedInstall(t);
  assert.equal(JSON.parse(await readFile(join(home, MARK), "utf8")).id, record.id);
});

test("a reset removes the recorded home when its mark matches, and not otherwise", async (t) => {
  const { dataDir, home, moved } = await recordedInstall(t);
  const skipped: string[] = [];
  assert.deepEqual(await wipeUnderMoveLocks(dataDir, [], { ...moved, skipped }), [home]);
  assert.deepEqual(skipped, []);
});

for (const [name, setup] of [
  ["no mark", async (victim: string) => { await writeFile(join(victim, "notes.txt"), "mine"); }],
  ["a mark with another id", async (victim: string) => { await writeFile(join(victim, "notes.txt"), "mine"); await writeFile(join(victim, MARK), JSON.stringify({ id: "someone-else" })); }],
  ["a mark that is not JSON", async (victim: string) => { await writeFile(join(victim, "notes.txt"), "mine"); await writeFile(join(victim, MARK), "{not json"); }],
] as const) {
  test(`a record that names a folder with ${name} is not followed: the folder is kept, named, and the reset is not finished`, async (t) => {
    const { dataDir, moved, point, root } = await recordedInstall(t);
    const victim = join(root, "documents");
    await mkdir(victim);
    await setup(victim);
    await point(victim);
    const plan = await remoteAccessPlan(dataDir, moved);
    assert.equal(plan.remove.includes(victim), false);
    assert.equal(plan.notes.some((note) => note.includes(victim)), true, "the preview names it");
    const skipped: string[] = [];
    const removed = await wipeUnderMoveLocks(dataDir, [], { ...moved, skipped });
    assert.equal(removed.includes(victim), false);
    assert.equal(skipped.some((line) => line.includes(victim)), true, "the reset reports it as left in place");
    assert.equal(await readFile(join(victim, "notes.txt"), "utf8"), "mine");
  });
}

test("a record that names a root, the account's home, or a folder that holds the data folder is refused at start and kept by a reset, even with a matching mark", async (t) => {
  const { dataDir, moved, point, record, root, where } = await recordedInstall(t);
  for (const reckless of [where.userHome, join(root, "data"), root, "/"]) {
    if (reckless !== "/") await writeFile(join(reckless, MARK), JSON.stringify({ id: record.id })); // a forged mark
    await point(reckless);
    await assert.rejects(settleWithConflict(dataDir, moved), refused(new RegExp(RECORD)));
    const skipped: string[] = [];
    const removed = await wipeUnderMoveLocks(dataDir, [], { ...moved, skipped });
    assert.equal(removed.includes(reckless), false, `${reckless} is not removed`);
    assert.equal(skipped.some((line) => line.includes(reckless)), true, `${reckless} is reported`);
    assert.equal(await exists(dataDir), true, "nothing else was asked to go");
  }
});

test("a recorded home that cannot be inspected stops the reset: nothing is removed and the record stays", { skip: asRoot || process.platform === "win32" }, async (t) => {
  const { dataDir, moved, point, root } = await recordedInstall(t);
  const sealed = join(root, "sealed");
  await mkdir(join(sealed, "home"), { recursive: true });
  await point(join(sealed, "home"));
  await chmod(sealed, 0o000);
  try {
    const plan = await remoteAccessPlan(dataDir, moved);
    assert.equal(plan.blocked, true);
    const skipped: string[] = [];
    assert.deepEqual(await wipeUnderMoveLocks(dataDir, [dataDir], { ...moved, skipped }), []);
    assert.equal(skipped.length > 0, true);
    assert.equal(await exists(join(dataDir, RECORD)), true, "the record that names the home is kept");
  } finally { await chmod(sealed, 0o755); }
});

test("a folder the reset must look at that cannot be inspected is not 'absent': nothing is removed", { skip: asRoot || process.platform === "win32" }, async (t) => {
  const { dataDir, moved, root } = await recordedInstall(t);
  const sealed = join(root, "s2", "dataconnect");
  await mkdir(sealed, { recursive: true });
  await chmod(sealed, 0o300); // written to but not read: the lock can be made, the folder cannot be listed
  try {
    assert.equal((await remoteAccessPlan(dataDir, moved)).blocked, true);
    const skipped: string[] = [];
    assert.deepEqual(await wipeUnderMoveLocks(dataDir, [dataDir], { ...moved, skipped }), []);
    assert.equal(await exists(join(dataDir, RECORD)), true);
    assert.equal(skipped.length > 0, true);
  } finally { await chmod(sealed, 0o755); }
});

test("when the record cannot be saved the start is refused with a message, and no second identity can follow", { skip: asRoot || process.platform === "win32" }, async (t) => {
  const { dataDir, where } = await bare(t);
  await chmod(dataDir, 0o500); // the data folder cannot be written to
  try {
    await assert.rejects(settleWithConflict(dataDir, where), refused(new RegExp(`could not save where remote access keeps its files[\\s\\S]*${RECORD}[\\s\\S]*the rest of DataConnect works`)));
    assert.equal(await exists(join(dataDir, RECORD)), false);
  } finally { await chmod(dataDir, 0o755); }
});

/** Time for a reset that has started to read the record and block on a held lock: short turns, none over 50 ms. */
const reachesLockWait = async () => { for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setTimeout(resolve, 25)); };

test("a record that changes while the reset waits for its locks removes nothing outside the locked set", async (t) => {
  const { dataDir, home, moved, point, record, root } = await recordedInstall(t);
  // Another folder this install made, outside what was locked.
  const other = join(root, "other");
  await mkdir(other);
  await writeFile(join(other, "keep.txt"), "kept");
  await writeFile(join(other, MARK), JSON.stringify({ id: record.id }));
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let holding!: () => void;
  const started = new Promise<void>((resolve) => { holding = resolve; });
  const holder = withMoveLock(home, async () => { holding(); await held; });
  await started;
  const skipped: string[] = [];
  const wiping = wipeUnderMoveLocks(dataDir, [], { ...moved, skipped, waitMs: 10_000 });
  await reachesLockWait(); // the reset is waiting for the lock on the home
  await point(other); // the record changes while it waits
  release();
  await holder;
  const removed = await wiping;
  assert.equal(removed.includes(other), false, "a folder that was not locked is not removed");
  assert.equal(await readFile(join(other, "keep.txt"), "utf8"), "kept");
  assert.equal(await exists(home), true, "nothing was removed: the reset refused");
  assert.equal(skipped.some((line) => /changed/i.test(line)), true, "and says why");
});

test("a recorded home replaced by another folder while the reset waits is not removed", async (t) => {
  const { dataDir, home, moved, record } = await recordedInstall(t);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let holding!: () => void;
  const started = new Promise<void>((resolve) => { holding = resolve; });
  const holder = withMoveLock(home, async () => { holding(); await held; });
  await started;
  const skipped: string[] = [];
  const wiping = wipeUnderMoveLocks(dataDir, [], { ...moved, skipped, waitMs: 10_000 });
  await reachesLockWait();
  // Same path, same mark, a different folder (another device and inode).
  await rename(home, `${home}-aside`);
  await cp(`${home}-aside`, home, { recursive: true });
  release();
  await holder;
  assert.equal((await wiping).includes(home), false);
  assert.equal(await exists(home), true);
  assert.equal(JSON.parse(await readFile(join(home, MARK), "utf8")).id, record.id);
  assert.equal(skipped.some((line) => /changed/i.test(line)), true);
});

test("two starts that record a first home at once end with one record and a mark that matches it", async (t) => {
  const { dataDir, where } = await bare(t);
  const [first, second] = await Promise.all([settleWithConflict(dataDir, where), settleWithConflict(dataDir, where)]);
  assert.deepEqual(first, second);
  const record = JSON.parse(await readFile(join(dataDir, RECORD), "utf8")) as { home: string; id: string };
  assert.equal(record.home, first.home);
  assert.equal(JSON.parse(await readFile(join(first.home, MARK), "utf8")).id, record.id, "the mark is the record's");
  assert.deepEqual(await settleWithConflict(dataDir, where), { home: first.home }, "a later start accepts it");
});

// The record is the decision. Two starts of one data folder that pick different homes (here: two accounts'
// own places) may both get as far as saving; the exclusive create of the record picks one, and the other
// start uses the winner's home, never its own.
function barrier() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

/** Two starts of one data folder, each in its own account, with the second held at saving until the first has finished. */
async function twoFirstStarts(t: test.TestContext, whileSaving?: (own: string) => Promise<void>) {
  const { dataDir, root, where } = await bare(t);
  const other = join(root, "account2");
  await mkdir(other);
  const firstAt = barrier();
  const secondAt = barrier();
  const saving = (arrive: () => void, wait: Promise<unknown>, own?: string) => ({
    writeFile: (async (path: string, data: string, options: never) => {
      if (path.includes(`${RECORD}.tmp-`)) { arrive(); await wait; if (own !== undefined) await whileSaving?.(own); }
      return writeFile(path, data, options);
    }) as MoveFiles["writeFile"],
  });
  const ownOf = async (where2: typeof where) => remoteHome(dataDir, where2);
  // A different account and a different state folder, so the two starts choose different homes whatever the length of the scratch path (a short one fits the state folder for both).
  const whereTwo = { ...where, env: { XDG_STATE_HOME: join(other, "s") }, userHome: other };
  const first = settleWithConflict(dataDir, { ...where, files: saving(firstAt.open, secondAt.opened) });
  const second = settleWithConflict(dataDir, { ...whereTwo, files: saving(secondAt.open, firstAt.opened.then(() => first.catch(() => undefined)), await ownOf(whereTwo)) });
  const results = await Promise.allSettled([first, second]);
  return { dataDir, results, own: [await ownOf(where), await ownOf(whereTwo)] as const };
}

test("two concurrent first starts that pick different homes end at the home the record names; the loser uses it and leaves nothing of its own", async (t) => {
  const { dataDir, results, own } = await twoFirstStarts(t);
  const [first, second] = results;
  assert.equal(first.status, "fulfilled");
  assert.equal(second.status, "fulfilled");
  const homes = [first, second].map((result) => (result as PromiseFulfilledResult<{ home: string }>).value.home);
  const record = JSON.parse(await readFile(join(dataDir, RECORD), "utf8")) as { home: string; id: string };
  assert.deepEqual(homes, [record.home, record.home], "both starts use the recorded home");
  assert.equal(record.home, own[0], "the start that saved first won");
  assert.equal(JSON.parse(await readFile(join(record.home, MARK), "utf8")).id, record.id);
  assert.equal(await exists(own[1]), false, "the loser's own folder and mark are gone");
  assert.deepEqual((await readdir(dataDir)).filter((name) => name.includes(".tmp-")), [], "no staged record is left");
});

test("a start that loses the record and holds files of its own refuses, and removes nothing", async (t) => {
  const { results, own } = await twoFirstStarts(t, async (ownFolder) => { await writeFile(join(ownFolder, "embedding-state.json"), '{"instanceId":"its-own"}'); });
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].status, "rejected");
  assert.equal((results[1] as PromiseRejectedResult).reason.code, "reachability_home_unusable");
  assert.equal(await readFile(join(own[1], "embedding-state.json"), "utf8"), '{"instanceId":"its-own"}');
});

test("a path is resolved by the system's own idea of where it is, and a made-up one by the seam", async () => {
  const dataDir = defaultDataDir.linux("/home/tnunamak");
  const where = { env: {}, platform: "linux", userHome: "/home/tnunamak" } as const;
  const moved = async (path: string) => path.replace(/^\/home\//, "/System/Volumes/Data/home/");
  assert.match(posix(await remoteHome(dataDir, { ...where, realpath: moved })), /^\/System\/Volumes\/Data\/home\/tnunamak\//);
  assert.match(posix(await remoteHome(dataDir, { ...where, realpath: made })), /^\/home\/tnunamak\/\.local\/state\//);
});

// What a start that loses the record cleans up is only what it made itself.
test("a start that finds the record already saved cleans nothing: an existing empty home and an old mark stay", async (t) => {
  const { dataDir, root, where } = await bare(t);
  const target = await remoteHome(dataDir, where);
  await mkdir(target, { recursive: true });
  await writeFile(join(target, MARK), JSON.stringify({ id: "left-by-an-earlier-start" }));
  // The winner: a marked folder and a record, saved after this start looked and before it saved.
  const winner = join(root, "winner");
  let saved = false;
  const realpathAndSave = async (path: string) => {
    if (path === target && !saved) {
      saved = true;
      await mkdir(winner);
      await writeFile(join(winner, MARK), JSON.stringify({ id: "winner-id" }));
      await writeFile(join(dataDir, RECORD), JSON.stringify({ version: 1, home: winner, id: "winner-id" }));
    }
    return path;
  };
  assert.deepEqual(await settleWithConflict(dataDir, { ...where, realpath: realpathAndSave }), { home: winner });
  assert.equal(saved, true, "the record was saved between this start's first look and its save");
  assert.equal(JSON.parse(await readFile(join(target, MARK), "utf8")).id, "left-by-an-earlier-start", "the old mark is not this start's to remove");
});

test("a data folder whose file system has no hard links is told so, with what to do", async (t) => {
  const { dataDir, where } = await bare(t);
  for (const code of ["EPERM", "ENOTSUP", "EXDEV"]) {
    const files: Partial<MoveFiles> = { link: (async () => { throw Object.assign(new Error(`${code}: operation not supported`), { code }); }) as MoveFiles["link"] };
    await assert.rejects(settleWithConflict(dataDir, { ...where, files }), refused(/hard links[\s\S]*file system[\s\S]*Move the data folder/));
    assert.equal(await exists(join(dataDir, RECORD)), false);
    assert.deepEqual((await readdir(dataDir)).filter((name) => name.includes(".tmp-")), [], "the staged record is removed");
  }
});

// --- The copy across disks: each file is synced through the handle that wrote it ------------------------
//
// A copied file is synced before it is closed, then given the source's mode. Syncing by a second open
// would need write access on Windows (so a read-only file could not be synced there on POSIX either).

test("a move across disks finishes when a file in the tree is read-only, and keeps its mode", { skip: asRoot || process.platform === "win32" }, async (t) => {
  const { dataDir, ...where } = await scratch(t);
  await chmod(join(where.legacy, "embedding-state.json"), 0o400);
  const home = await settleDesktopGozarHome(dataDir, { ...where, files: crossDiskFiles(where) });
  assert.deepEqual(await tree(home), identity);
  assert.equal((await stat(join(home, "embedding-state.json"))).mode & 0o777, 0o400, "the file's mode is the source's");
  assert.equal(await exists(where.legacy), false);
});

test("a move across disks finishes when the earlier folder itself cannot be written to (0500), and the new folder takes its other modes last, the owner keeping full access; where the system will not rename such a folder, the start is refused and nothing is changed", { skip: asRoot || process.platform === "win32" }, async (t) => {
  const { dataDir, ...where } = await scratch(t);
  await chmod(where.legacy, 0o500);
  if (renameNeedsWriteAccess) {
    try {
      await assert.rejects(settleDesktopGozarHome(dataDir, { ...where, files: crossDiskFiles(where) }), refused(/set the earlier remote access folder[\s\S]*Nothing was changed/));
      assert.deepEqual(await custodyOf(where.legacy), []);
      assert.equal(await exists(await remoteHome(dataDir, where)), false);
      assert.equal((await stat(where.legacy)).mode & 0o777, 0o500, "the folder's mode is as it was");
    } finally { await chmod(where.legacy, 0o700); }
    return;
  }
  const home = await settleDesktopGozarHome(dataDir, { ...where, files: crossDiskFiles(where) });
  assert.deepEqual(await tree(home), identity);
  assert.equal((await stat(home)).mode & 0o777, 0o700, "the owner keeps full access to the home: the app writes its owner mark and record in it");
  assert.equal(await exists(where.legacy), false);
  assert.equal(await exists(join(home, ".moved-from.json")), false);
});

// A write may take fewer bytes than it was given. The copy writes the rest, and a write that makes no
// progress is an error, not a silently shorter file.
const shortWrites = (step: number): typeof open => (async (path: string, flags: string, mode: number) => {
  const handle = await open(path, flags as never, mode);
  if (flags !== "wx") return handle;
  return new Proxy(handle, {
    get(target, key) {
      if (key !== "write") { const value = Reflect.get(target, key) as unknown; return typeof value === "function" ? value.bind(target) : value; }
      return async (buffer: Buffer, offset: number, length: number) => target.write(buffer, offset, Math.min(length, step));
    },
  });
}) as typeof open;

test("a copy that is given short writes writes every byte", async (t) => {
  const { dataDir } = await scratch(t);
  const source = join(dataDir, "source.bin");
  const data = Buffer.from("0123456789".repeat(1000));
  await writeFile(source, data);
  const to = join(dataDir, "copy.bin");
  await copyTreeSynced(source, to, { filter: async () => true, open: shortWrites(7) });
  assert.deepEqual(await readFile(to), data);
});

test("a copy whose write makes no progress fails instead of leaving a shorter file", async (t) => {
  const { dataDir } = await scratch(t);
  const source = join(dataDir, "source.bin");
  await writeFile(source, "some bytes");
  await assert.rejects(copyTreeSynced(source, join(dataDir, "copy.bin"), { filter: async () => true, open: shortWrites(0) }), /no progress/);
});

// --- Removing the earlier folder is cleanup, never a condition of using the new home ---------------------
//
// Once the copy is published and checked, and the home is recorded, the new home is the one in use. The
// earlier folder is then in custody (renamed beside its old path before the copy), and removing it is
// best-effort: if it fails, the start still returns the new home, says which folder is left over and why,
// and the next start tries again without waiting for it. Only the custody folder is ever removed.

test("a read-only folder inside the earlier folder does not stop the move: the new home is returned and used at once, and the leftover is reported", { skip: asRoot || process.platform === "win32" }, async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  const files = crossDiskFiles(where);
  await chmod(join(where.legacy, "custody"), 0o500); // its files cannot be removed
  const rootMode = (await stat(where.legacy)).mode & 0o777;
  let custody = "";
  try {
    const first = await settleWithConflict(dataDir, { ...where, files });
    custody = await custodyFolderOf(where.legacy);
    assert.equal(first.home, target, "the new home is the one in use");
    assert.equal(first.conflict, undefined);
    assert.equal(first.leftover?.path, custody);
    assert.match(first.leftover?.why ?? "", /EACCES[\s\S]*custody/, "what blocked it, and where");
    assert.deepEqual(await tree(target), identity, "the new home holds everything");
    assert.equal(JSON.parse(await readFile(join(dataDir, RECORD), "utf8")).home, target, "the record points at the new home");
    assert.equal((await stat(custody)).mode & 0o777, rootMode, "the folder's mode was not changed: its root was writable");
    assert.equal(await exists(join(target, ".moved-from.json")), true, "the marker stays while the custody folder does, so a restart knows which is which");
    assert.equal(await exists(where.legacy), false, "the earlier path is empty");
    // A restart uses the new home at once, and says the same about the leftover.
    const again = await settleWithConflict(dataDir, { ...where, files });
    assert.equal(again.home, target);
    assert.equal(again.leftover?.path, custody);
    assert.deepEqual(await tree(target), identity);
  } finally {
    await chmod(join(custody, "custody"), 0o700);
    await chmod(join(target, "custody"), 0o700);
  }
  // Once it can be removed, the next start removes it and the marker, and reports nothing.
  assert.deepEqual(await settleWithConflict(dataDir, { ...where, files }), { home: target });
  assert.deepEqual(await custodyOf(where.legacy), []);
  assert.equal(await exists(join(target, ".moved-from.json")), false);
});

test("a custody folder that cannot be written to is made writable only for the removal, and put back when the removal still fails", { skip: asRoot || process.platform === "win32" || renameNeedsWriteAccess }, async (t) => {
  const { dataDir, ...where } = await scratch(t);
  await chmod(join(where.legacy, "custody"), 0o500);
  await chmod(where.legacy, 0o500);
  let custody = "";
  try {
    const settled = await settleWithConflict(dataDir, { ...where, files: crossDiskFiles(where) });
    custody = await custodyFolderOf(where.legacy);
    assert.equal(settled.home, await remoteHome(dataDir, where));
    assert.equal(settled.leftover?.path, custody);
    assert.equal((await stat(custody)).mode & 0o777, 0o500, "put back as it was");
  } finally {
    if (custody !== "") { await chmod(custody, 0o700); await chmod(join(custody, "custody"), 0o700); }
    await chmod(join(await remoteHome(dataDir, where), "custody"), 0o700); // the copy has the same mode
  }
});

test("a removal that fails is reported with its path and cause on every platform, and a start never throws for it (injected)", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  let failing = true;
  const files = crossDiskFiles(where, {
    rm: (async (path: string, options: never) => {
      if (failing && isCustodyPath(where.legacy, path)) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES", path: join(path, "custody", "sealed") });
      return rm(path, options);
    }) as MoveFiles["rm"],
  });
  const first = await settleWithConflict(dataDir, { ...where, files });
  const custody = await custodyFolderOf(where.legacy);
  assert.equal(first.home, target);
  assert.equal(first.leftover?.path, custody);
  assert.match(first.leftover?.why ?? "", /EACCES[\s\S]*sealed/);
  assert.deepEqual(await tree(custody), identity, "the folder in custody is untouched by the failed removal");
  assert.equal((await settleWithConflict(dataDir, { ...where, files })).home, target, "a restart uses the new home at once");
  failing = false;
  assert.deepEqual(await settleWithConflict(dataDir, { ...where, files }), { home: target });
  assert.deepEqual(await custodyOf(where.legacy), []);
  assert.equal(await exists(join(target, ".moved-from.json")), false);
});

// --- Once the record names the new home, it is the only home -------------------------------------------
//
// Before the record names the new home, a start decides what a stopped move left by the state it finds. After it,
// and once the ownership checks pass, the new home is the only runnable home: what is still in custody is cleanup
// that needs attention, never an alternative and never compared by content.

/** An install whose move left the earlier folder in custody (its removal fails), recorded; the removal works again after `heal`. */
async function moveWithLeftover(t: test.TestContext) {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  let failing = true;
  const files = crossDiskFiles(where, {
    rm: (async (path: string, options: never) => {
      if (failing && isCustodyPath(where.legacy, path)) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES", path: join(path, "custody", "sealed") });
      return rm(path, options);
    }) as MoveFiles["rm"],
  });
  const first = await settleWithConflict(dataDir, { ...where, files });
  const custody = await custodyFolderOf(where.legacy);
  assert.equal(first.home, target);
  assert.equal(first.leftover?.path, custody);
  return { dataDir, where, target, custody, files, heal: () => { failing = false; } };
}

test("a file in the new home that the running app changed does not make the earlier folder win a restart (injected)", async (t) => {
  const { dataDir, where, target, custody, files, heal } = await moveWithLeftover(t);
  await writeFile(join(target, "embedding-state.json"), '{"instanceId":"changed-by-the-running-app"}'); // the folder in custody still holds the old bytes
  const again = await settleWithConflict(dataDir, { ...where, files });
  assert.equal(again.home, target, "the recorded home stays the home");
  assert.equal(again.conflict, undefined, "nothing is compared by content any more");
  assert.equal(again.leftover?.path, custody);
  assert.equal(JSON.parse(await readFile(join(target, "embedding-state.json"), "utf8")).instanceId, "changed-by-the-running-app");
  heal();
  assert.deepEqual(await settleWithConflict(dataDir, { ...where, files }), { home: target }, "when it can be removed, it is, whatever the new home holds");
  assert.deepEqual(await custodyOf(where.legacy), []);
  assert.equal(await exists(join(target, ".moved-from.json")), false);
});

test("a read-only folder left in custody, then a changed file in the new home: the new home stays the home", { skip: asRoot || process.platform === "win32" }, async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  const files = crossDiskFiles(where);
  await chmod(join(where.legacy, "custody"), 0o500);
  let custody = "";
  try {
    const first = await settleWithConflict(dataDir, { ...where, files });
    custody = await custodyFolderOf(where.legacy);
    assert.equal(first.leftover?.path, custody);
    await chmod(join(target, "custody"), 0o700);
    await writeFile(join(target, "custody", "sealed"), "changed-by-the-running-app"); // the file the custody folder kept
    const again = await settleWithConflict(dataDir, { ...where, files });
    assert.equal(again.home, target);
    assert.equal(again.conflict, undefined);
    assert.equal(again.leftover?.path, custody);
    assert.equal(await readFile(join(target, "custody", "sealed"), "utf8"), "changed-by-the-running-app");
  } finally { await chmod(join(custody, "custody"), 0o700); await chmod(join(target, "custody"), 0o700); }
});

test("an earlier folder this install did not move is not used and not removed once the new home is recorded", async (t) => {
  const { dataDir, ...where } = await scratch(t); // its earlier folder is too long to use, so it moves
  const first = await settleWithConflict(dataDir, where);
  const legacy = join(dataDir, "reachability");
  assert.equal(await exists(legacy), false);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, "embedding-state.json"), '{"instanceId":"from-another-install"}');
  const again = await settleWithConflict(dataDir, where);
  assert.equal(again.home, first.home);
  assert.equal(again.leftover?.path, legacy);
  assert.equal(await readFile(join(legacy, "embedding-state.json"), "utf8"), '{"instanceId":"from-another-install"}', "not removed: it is not a copy this install made");
});

test("the owner's chosen way at the earlier path is in use: no start advises to delete it", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const { home } = await settleWithConflict(dataDir, where);
  const way = join(where.legacy, CHOSEN_WAY_FILE);
  await mkdir(where.legacy, { recursive: true });
  await writeFile(way, '{"way":"a","need":"anywhere"}');
  await writeFile(`${way}.1.pending`, ""); // a save that a stop cut short
  assert.deepEqual(await settleWithConflict(dataDir, where), { home }, "nothing is left over");

  await writeFile(join(where.legacy, "embedding-state.json"), '{"instanceId":"from-another-install"}');
  const mixed = await settleWithConflict(dataDir, where);
  assert.equal(mixed.leftover?.path, where.legacy);
  assert.match(mixed.leftover?.why ?? "", /keep that file, it holds your choice of remote access/);
  assert.equal(await exists(way), true);
});

test("a start with nothing recorded does not take the owner's chosen way for an earlier version's files", async (t) => {
  const { dataDir, where } = await bare(t);
  const way = join(dataDir, "reachability", CHOSEN_WAY_FILE);
  await mkdir(join(dataDir, "reachability"));
  await writeFile(way, '{"way":"a","need":"anywhere"}');
  const settled = await settleWithConflict(dataDir, where);
  assert.notEqual(settled.home, join(dataDir, "reachability"));
  assert.equal(settled.leftover, undefined);
  assert.equal(await exists(way), true, "the choice stays where the app reads it");
});

test("a marker that cannot be removed after a verified move is reported, and the home is still returned (injected)", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  const files = crossDiskFiles(where, {
    rm: (async (path: string, options: never) => {
      if (path === join(target, ".moved-from.json")) throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY", path });
      return rm(path, options);
    }) as MoveFiles["rm"],
  });
  const settled = await settleWithConflict(dataDir, { ...where, files });
  assert.equal(settled.home, target);
  assert.equal(settled.leftover?.path, join(target, ".moved-from.json"));
  assert.match(settled.leftover?.why ?? "", /EBUSY/);
  assert.deepEqual(await custodyOf(where.legacy), [], "the custody folder itself was removed");
});

test("a mode that cannot be put back on the custody folder is part of what is reported (injected)", { skip: asRoot || process.platform === "win32" || renameNeedsWriteAccess }, async (t) => {
  const { dataDir, ...where } = await scratch(t);
  await chmod(join(where.legacy, "custody"), 0o500);
  await chmod(where.legacy, 0o500);
  const target = await remoteHome(dataDir, where);
  let custody = "";
  try {
    const files = crossDiskFiles(where, {
      chmod: (async (path: string, mode: number) => {
        if (isCustodyPath(where.legacy, path) && mode === 0o500) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
        return chmod(path, mode);
      }) as MoveFiles["chmod"],
    });
    const settled = await settleWithConflict(dataDir, { ...where, files });
    custody = await custodyFolderOf(where.legacy);
    assert.equal(settled.home, target);
    assert.match(settled.leftover?.why ?? "", /put back|restore/i);
    assert.match(settled.leftover?.why ?? "", /EPERM/);
  } finally {
    if (custody !== "") { await chmod(custody, 0o700); await chmod(join(custody, "custody"), 0o700); }
    await chmod(join(target, "custody"), 0o700);
  }
});

// --- The state table of the PR body: the rest of the rows ----------------------------------------------------

const MARKER_FILE = ".moved-from.json";

test("the marker names the earlier folder, the custody folder with its device and inode, the published folder with its device, inode and digest, and the folder's mode", async (t) => {
  const { where, target, custody } = await moveWithLeftover(t);
  const marker = JSON.parse(await readFile(join(target, MARKER_FILE), "utf8")) as Record<string, unknown>;
  const idOf = async (path: string) => { const info = await lstat(path, { bigint: true }); return identityOf(info); };
  assert.deepEqual(marker, {
    from: where.legacy,
    custody,
    custodyId: await idOf(custody),
    published: { id: await idOf(target), digest: await treeDigest(target) },
    mode: (await stat(custody)).mode & 0o7777,
  });
});

test("row 11: a folder that takes the earlier path after the move is not removed, is reported, and the custody folder still goes", async (t) => {
  const { dataDir, where, target, files, heal } = await moveWithLeftover(t);
  heal(); // removal works: it is the custody name that decides what goes
  await mkdir(where.legacy);
  await writeFile(join(where.legacy, "sentinel.txt"), "not this install's");
  const again = await settleWithConflict(dataDir, { ...where, files });
  assert.equal(again.home, target);
  assert.equal(again.leftover?.path, where.legacy, "the folder at the earlier path is reported");
  assert.equal(await readFile(join(where.legacy, "sentinel.txt"), "utf8"), "not this install's", "the replacement survives");
  assert.deepEqual(await custodyOf(where.legacy), [], "what the move took into custody is removed");
  assert.equal(await exists(join(target, MARKER_FILE)), false);
  const next = await settleWithConflict(dataDir, { ...where, files });
  assert.equal(next.leftover?.path, where.legacy);
  assert.equal(await exists(join(where.legacy, "sentinel.txt")), true);
});

test("row 11: an earlier path that became a link is not removed or followed, and is reported", { skip: process.platform === "win32" }, async (t) => {
  const { dataDir, where, target, files, heal } = await moveWithLeftover(t);
  heal();
  const elsewhere = `${where.userHome}-elsewhere`;
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, "sentinel.txt"), "not this install's");
  await symlink(elsewhere, where.legacy);
  const again = await settleWithConflict(dataDir, { ...where, files });
  assert.equal(again.home, target);
  assert.equal(again.leftover?.path, where.legacy);
  assert.equal((await lstat(where.legacy)).isSymbolicLink(), true, "the link is still there");
  assert.equal(await readFile(join(elsewhere, "sentinel.txt"), "utf8"), "not this install's");
  assert.deepEqual(await custodyOf(where.legacy), []);
});

test("row 6: before the record, a copy that was published and a folder made again at the earlier path: the copy is adopted, the new folder is left alone", async (t) => {
  const { dataDir, where, target, custody } = await publishedUnrecorded(t);
  await mkdir(where.legacy);
  await writeFile(join(where.legacy, "embedding-state.json"), saved["embedding-state.json"]); // identical to a file the new home holds
  const settled = await settleWithConflict(dataDir, where);
  assert.equal(settled.home, target);
  assert.equal(settled.leftover?.path, where.legacy, "reported, never removed");
  assert.equal(await readFile(join(where.legacy, "embedding-state.json"), "utf8"), saved["embedding-state.json"]);
  assert.equal(await exists(custody), false, "what the move took into custody is removed");
  assert.deepEqual(await tree(target), identity);
});

test("row 9: a marker left with no custody folder is cleared by the next start", async (t) => {
  const { dataDir, where, target, custody, files } = await moveWithLeftover(t);
  await rm(custody, { recursive: true }); // a start that stopped between removing the custody folder and the marker
  assert.deepEqual(await settleWithConflict(dataDir, { ...where, files }), { home: target });
  assert.equal(await exists(join(target, MARKER_FILE)), false);
});

test("row 13: the recorded home is used even when the earlier folder's path now fits", async (t) => {
  const { dataDir, where } = await bare(t);
  const first = await settleWithConflict(dataDir, where);
  const legacy = join(dataDir, "reachability");
  if (!socketHomeFit(legacy, "linux").fits) return t.skip("this scratch folder is too long to fit");
  await mkdir(legacy);
  await writeFile(join(legacy, "embedding-state.json"), '{"instanceId":"another"}');
  const again = await settleWithConflict(dataDir, where);
  assert.equal(again.home, first.home, "the record is read before the earlier folder is looked at");
  assert.equal(again.leftover?.path, legacy);
  assert.equal(await readFile(join(legacy, "embedding-state.json"), "utf8"), '{"instanceId":"another"}', "and it is not removed");
});

test("row 14: a record that is invalid is refused even when the earlier folder fits", async (t) => {
  const { dataDir, where } = await bare(t);
  const legacy = join(dataDir, "reachability");
  if (!socketHomeFit(legacy, "linux").fits) return t.skip("this scratch folder is too long to fit");
  await mkdir(legacy);
  await writeFile(join(legacy, "embedding-state.json"), "{}");
  await writeFile(join(dataDir, RECORD), "{not json");
  await assert.rejects(settleWithConflict(dataDir, where), refused(new RegExp(RECORD)));
  assert.equal(await readFile(join(legacy, "embedding-state.json"), "utf8"), "{}");
});

test("cleanup after a recorded move never waits for a held lock: the start returns the home and says it did not try", async (t) => {
  const { dataDir, where, target, custody, files } = await moveWithLeftover(t);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let holding!: () => void;
  const started = new Promise<void>((resolve) => { holding = resolve; });
  const holder = withMoveLock(target, async () => { holding(); await held; });
  await started;
  let done = false;
  const settling = settleWithConflict(dataDir, { ...where, files, lockWaitMs: 30_000 }).then((result) => { done = true; return result; });
  await reachesLockWait();
  const returnedWhileHeld = done;
  release();
  await holder;
  const result = await settling;
  assert.equal(returnedWhileHeld, true, "the start did not wait for the lock");
  assert.equal(result.home, target);
  assert.equal(result.leftover?.path, where.legacy);
  assert.deepEqual(await tree(custody), identity, "nothing was removed");
});

// --- Custody: the move takes the earlier folder first --------------------------------------------------------
//
// Every crash point of a move across disks, as the state it leaves: the earlier folder renamed to its custody
// name, a stage being copied, a copy published, the home recorded, the custody folder removed, the marker removed.

/**
 * What a start that stopped after publishing leaves, before the home is recorded: made by a real move whose record
 * cannot be saved. The folder in custody, the copy at the new home, and a marker with everything it recorded.
 */
async function publishedUnrecorded(t: test.TestContext) {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  const stopsBeforeRecord = crossDiskFiles(where, { link: (async () => { throw Object.assign(new Error("EIO: the start stopped"), { code: "EIO" }); }) as MoveFiles["link"] });
  await assert.rejects(settleWithConflict(dataDir, { ...where, files: stopsBeforeRecord }), /could not save where remote access keeps its files/);
  const custody = await custodyFolderOf(where.legacy);
  assert.equal(await exists(join(dataDir, RECORD)), false, "nothing is recorded");
  assert.deepEqual(await tree(target), identity);
  return { dataDir, where, target, custody, crossDisk: crossDiskFiles(where) };
}

test("the copy is made from the custody folder, and the earlier path is empty while it is made", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const seen: { from?: string; pathEmpty?: boolean; custodies?: number } = {};
  const files = crossDiskFiles(where, {
    cp: (async (from: string, to: string, options: Parameters<typeof copyTreeSynced>[2]) => {
      seen.from = from;
      seen.pathEmpty = !(await exists(where.legacy));
      seen.custodies = (await custodyOf(where.legacy)).length;
      return copyTreeSynced(from, to, options);
    }) as MoveFiles["cp"],
  });
  const target = await remoteHome(dataDir, where);
  assert.deepEqual(await settleWithConflict(dataDir, { ...where, files }), { home: target });
  assert.equal(isCustodyPath(where.legacy, seen.from ?? ""), true, `copied from ${seen.from}`);
  assert.equal(seen.pathEmpty, true);
  assert.equal(seen.custodies, 1);
});

for (const crossDisk of [false, true]) {
  const how = crossDisk ? "across disks" : "on one disk";
  test(`crash point 1: stopped after the earlier folder went into custody, before any copy (${how}): the next start finishes the move`, async (t) => {
    const { dataDir, ...where } = await scratch(t);
    const target = await remoteHome(dataDir, where);
    await rename(where.legacy, `${where.legacy}.moving-0a0b0c0d`);
    const settled = await settleWithConflict(dataDir, crossDisk ? { ...where, files: crossDiskFiles(where) } : where);
    assert.deepEqual(settled, { home: target });
    assert.deepEqual(await tree(target), identity);
    assert.deepEqual(await custodyOf(where.legacy), []);
    assert.equal(await exists(where.legacy), false);
    assert.equal(await exists(join(target, MARKER_FILE)), false);
  });

  test(`crash point 2: stopped with a finished copy staged, before it was published (${how}): the stage is discarded and the move starts over`, async (t) => {
    const { dataDir, ...where } = await scratch(t);
    const target = await remoteHome(dataDir, where);
    const custody = `${where.legacy}.moving-0a0b0c0d`;
    await rename(where.legacy, custody);
    const stage = `${target}.incoming-1-aabbccdd`;
    await mkdir(join(target, ".."), { recursive: true });
    await cp(custody, stage, { recursive: true });
    await writeFile(join(stage, MARKER_FILE), JSON.stringify({ from: where.legacy, custody, mode: 0o700 }));
    const settled = await settleWithConflict(dataDir, crossDisk ? { ...where, files: crossDiskFiles(where) } : where);
    assert.deepEqual(settled, { home: target });
    assert.deepEqual(await tree(target), identity);
    assert.deepEqual(await beside(target), [basename(target)], "the stage is gone");
    assert.deepEqual(await custodyOf(where.legacy), []);
  });
}

test("crash point 3: stopped after the copy was published, before the home was recorded: the next start proves the copy, records it and removes the custody folder", async (t) => {
  const { dataDir, where, target, custody } = await publishedUnrecorded(t);
  assert.deepEqual(await settleWithConflict(dataDir, where), { home: target });
  assert.equal(JSON.parse(await readFile(join(dataDir, RECORD), "utf8")).home, target, "the home is recorded");
  assert.equal(await exists(custody), false, "the custody folder is removed after the record");
  assert.equal(await exists(where.legacy), false);
  assert.equal(await exists(join(target, MARKER_FILE)), false);
  assert.deepEqual(await tree(target), identity);
});

test("row 7: before the record, a marker left with no custody folder and no earlier folder: the new home is recorded and the marker removed", async (t) => {
  const { dataDir, where, target, custody } = await publishedUnrecorded(t);
  await rm(custody, { recursive: true }); // a start that stopped between removing the custody folder and the marker, before it recorded
  assert.deepEqual(await settleWithConflict(dataDir, where), { home: target });
  assert.equal(JSON.parse(await readFile(join(dataDir, RECORD), "utf8")).home, target);
  assert.equal(await exists(join(target, MARKER_FILE)), false);
  assert.deepEqual(await tree(target), identity);
});

test("crash point 3: the earlier folder is removed only after the home is recorded", async (t) => {
  const { dataDir, where, target, custody } = await publishedUnrecorded(t);
  let recordedWhenRemoved: boolean | undefined;
  const files: Partial<MoveFiles> = { rm: (async (path: string, options: never) => {
    if (path === custody) recordedWhenRemoved = await exists(join(dataDir, RECORD));
    return rm(path, options);
  }) as MoveFiles["rm"] };
  assert.deepEqual(await settleWithConflict(dataDir, { ...where, files }), { home: target });
  assert.equal(recordedWhenRemoved, true);
});

// After a restart, what is at the new home is adopted only when what the marker recorded at publish time proves it is
// the copy the move published, and it still covers the custody folder. Anything else: both folders are left as they are,
// nothing is recorded, nothing is removed, and the start is refused with what to do. Nothing is renamed back.

const marked = async (target: string, change: (marker: Record<string, unknown>) => void) => {
  const marker = JSON.parse(await readFile(join(target, MARKER_FILE), "utf8")) as Record<string, unknown>;
  change(marker);
  await writeFile(join(target, MARKER_FILE), JSON.stringify(marker));
};
const proofs: [string, (setup: { where: { legacy: string }; target: string; custody: string }) => Promise<void>][] = [
  ["a different folder with the same files at the new home (another device and inode)", async ({ target }) => swapForCopy(target)],
  ["a file in the published folder changed (the digest differs)", async ({ target }) => writeFile(join(target, "embedding-state.json"), '{"instanceId":"changed"}')],
  ["a file added to the published folder", async ({ target }) => writeFile(join(target, "extra.json"), "{}")],
  ["the marker records no published folder", async ({ target }) => marked(target, (marker) => { delete marker.published; })],
  ["the marker records no digest", async ({ target }) => marked(target, (marker) => { marker.published = { id: (marker.published as { id: string }).id }; })],
  ["the marker records no custody identity", async ({ target }) => marked(target, (marker) => { delete marker.custodyId; })],
  ["the marker records another custody identity", async ({ target }) => marked(target, (marker) => { marker.custodyId = "1:1"; })],
  ["the marker names no custody folder", async ({ target, where }) => marked(target, (marker) => { marker.custody = `${where.legacy}.moving-ffff`; })],
  ["the custody folder was replaced by a different folder with the same name", async ({ custody }) => { await rename(custody, `${custody}-aside`); await cp(`${custody}-aside`, custody, { recursive: true }); }],
  ["a file in the custody folder that the copy lacks", async ({ custody }) => writeFile(join(custody, "newer.json"), "{}")],
];
for (const [what, spoil] of proofs) {
  test(`restart: ${what}: the copy is not adopted, both folders are kept and reported, and nothing is recorded`, async (t) => {
    const { dataDir, where, target, custody } = await publishedUnrecorded(t);
    await spoil({ where, target, custody });
    const before = { target: await readdir(target), custody: await readdir(custody) };
    await assert.rejects(settleWithConflict(dataDir, { ...where, files: crossDiskFiles(where) }), refused(/cannot prove/));
    assert.equal(await exists(custody), true, "the custody folder is not removed");
    assert.equal(await exists(target), true, "the folder at the new home is not removed");
    assert.deepEqual({ target: await readdir(target), custody: await readdir(custody) }, before, "nothing was changed in either");
    assert.equal(await exists(where.legacy), false, "nothing is renamed back");
    assert.equal(await exists(join(dataDir, RECORD)), false, "nothing is recorded");
  });
}

test("restart: a swap after the marker was read, or during the final marker read, is caught by the identity read last", async (t) => {
  for (const swapAt of [1, 2]) {
    const { dataDir, where, target, custody } = await publishedUnrecorded(t);
    let reads = 0;
    const files: Partial<MoveFiles> = { readFile: (async (path: string, ...rest: unknown[]) => {
      const text = await (readFile as (...args: unknown[]) => Promise<string>)(path, ...rest);
      if (path === join(target, MARKER_FILE) && ++reads === swapAt) await swapForCopy(target); // after the marker is read, before the folder's identity is
      return text;
    }) as MoveFiles["readFile"] };
    await assert.rejects(settleWithConflict(dataDir, { ...where, files }), refused(/cannot prove/), `swapped at read ${swapAt}`);
    assert.equal(reads >= swapAt, true, `the marker was read ${swapAt} times`);
    assert.deepEqual(await tree(custody), identity, "the custody folder is whole");
    assert.equal(await exists(join(dataDir, RECORD)), false);
  }
});

test("restart: an earlier path made again beside a proved copy: the copy is adopted, the new folder is left alone (row 6)", async (t) => {
  const { dataDir, where, target } = await publishedUnrecorded(t);
  await mkdir(where.legacy);
  await writeFile(join(where.legacy, "embedding-state.json"), "{}");
  const settled = await settleWithConflict(dataDir, where);
  assert.equal(settled.home, target);
  assert.equal(settled.leftover?.path, where.legacy);
  assert.equal(await readFile(join(where.legacy, "embedding-state.json"), "utf8"), "{}");
});

// The cleanup authority: the custody folder is removed, and its mode changed, only while the path is still the folder
// this install renamed (a real folder with the device and inode the marker recorded right after the rename).

test("cleanup refuses a custody folder that was replaced by a different folder with the same name, and changes nothing", async (t) => {
  const { dataDir, where, target, custody, files, heal } = await moveWithLeftover(t);
  heal();
  await rename(custody, `${custody}-aside`);
  await mkdir(custody);
  await writeFile(join(custody, "sentinel.txt"), "not this install's");
  const again = await settleWithConflict(dataDir, { ...where, files });
  assert.equal(again.home, target);
  assert.equal(again.leftover?.path, custody);
  assert.match(again.leftover?.why ?? "", /not the folder this install put aside/);
  assert.equal(await readFile(join(custody, "sentinel.txt"), "utf8"), "not this install's", "the replacement survives");
  assert.deepEqual(await tree(`${custody}-aside`), identity, "the folder that was put aside is untouched too");
  assert.equal(await exists(join(target, MARKER_FILE)), true, "the marker stays while the custody name is unsettled");
});

test("cleanup refuses when the marker did not record which folder was put aside", async (t) => {
  const { dataDir, where, target, custody, files, heal } = await moveWithLeftover(t);
  heal();
  await marked(target, (marker) => { delete marker.custodyId; });
  const again = await settleWithConflict(dataDir, { ...where, files });
  assert.equal(again.leftover?.path, custody);
  assert.match(again.leftover?.why ?? "", /does not say which folder/);
  assert.deepEqual(await tree(custody), identity, "nothing was removed");
});

test("a custody folder replaced between the failed removal and the chmod is not chmod'd or removed", { skip: asRoot || process.platform === "win32" }, async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  let replaced = ""; // the removal fails (EACCES) and cleanup then considers a chmod, while the name has been given to another folder
  const files = crossDiskFiles(where, { rm: (async (path: string, options: never) => {
    if (isCustodyPath(where.legacy, path) && replaced === "") {
      replaced = path;
      await rename(path, `${path}-aside`);
      await mkdir(path);
      await writeFile(join(path, "sentinel.txt"), "not this install's");
      await chmod(path, 0o500); // a folder that looks like the one that needs the chmod
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }
    return rm(path, options);
  }) as MoveFiles["rm"] });
  try {
    const settled = await settleWithConflict(dataDir, { ...where, files });
    assert.equal(settled.home, target);
    assert.equal(settled.leftover?.path, replaced);
    assert.match(settled.leftover?.why ?? "", /not the folder this install put aside/);
    assert.equal((await stat(replaced)).mode & 0o777, 0o500, "the replacement's mode was not changed");
    assert.equal(await readFile(join(replaced, "sentinel.txt"), "utf8"), "not this install's");
  } finally {
    if (replaced !== "") { await chmod(replaced, 0o700); await chmod(`${replaced}-aside`, 0o700); }
  }
});

test("a stopped move whose earlier path was made again: both are kept, and neither is removed", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const custody = `${where.legacy}.moving-0a0b0c0d`;
  await rename(where.legacy, custody);
  await mkdir(where.legacy);
  await writeFile(join(where.legacy, "embedding-state.json"), '{"instanceId":"made-again"}');
  const settled = await settleWithConflict(dataDir, where);
  assert.deepEqual(settled, { home: where.legacy, conflict: { kept: where.legacy, other: custody } });
  assert.deepEqual(await tree(custody), identity);
  assert.deepEqual(await tree(where.legacy), { "embedding-state.json": '{"instanceId":"made-again"}' });
  assert.equal(await exists(join(dataDir, RECORD)), false, "nothing was recorded");
});

test("two folders in custody beside the earlier path: the start is refused and nothing is removed", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const first = `${where.legacy}.moving-0a0b0c0d`;
  const second = `${where.legacy}.moving-0000ffff`;
  await rename(where.legacy, first);
  await cp(first, second, { recursive: true });
  await assert.rejects(settleWithConflict(dataDir, where), refused(/cannot tell which/));
  assert.deepEqual(await tree(first), identity);
  assert.deepEqual(await tree(second), identity);
});

test("a folder that cannot be put into custody is refused clearly, and nothing is changed", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const files: Partial<MoveFiles> = { rename: (async (from: string, to: string) => {
    if (from !== where.legacy) return rename(from, to);
    throw to.startsWith(`${where.legacy}.moving-`) ? Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }) : exdev;
  }) as MoveFiles["rename"] };
  await assert.rejects(settleWithConflict(dataDir, { ...where, files }), refused(/set the earlier remote access folder[\s\S]*EACCES[\s\S]*Nothing was changed/));
  assert.deepEqual(await tree(where.legacy), identity, "the earlier folder is whole, where it was");
  assert.deepEqual(await custodyOf(where.legacy), []);
  assert.equal(await exists(await remoteHome(dataDir, where)), false);
  assert.equal(await exists(join(dataDir, RECORD)), false);
});

test("a folder another process has open for a moment is put into custody on the next try; one that stays in use is refused", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  let busy = 2;
  const flaky: Partial<MoveFiles> = crossDiskFiles(where, { rename: (async (from: string, to: string) => {
    if (from === where.legacy && isCustodyPath(where.legacy, to)) {
      if (busy > 0) { busy -= 1; throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" }); }
      return rename(from, to);
    }
    if (from === where.legacy) throw exdev;
    return rename(from, to);
  }) as MoveFiles["rename"] });
  assert.deepEqual(await settleWithConflict(dataDir, { ...where, files: flaky }), { home: target });
  assert.deepEqual(await tree(target), identity);
  // One that stays in use is refused with nothing changed.
  const second = await scratch(t);
  const stuck: Partial<MoveFiles> = crossDiskFiles(second, { rename: (async (from: string, to: string) => {
    if (from === second.legacy && isCustodyPath(second.legacy, to)) throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
    if (from === second.legacy) throw exdev;
    return rename(from, to);
  }) as MoveFiles["rename"] });
  await assert.rejects(settleWithConflict(second.dataDir, { ...second, files: stuck }), refused(/set the earlier remote access folder[\s\S]*EBUSY[\s\S]*Nothing was changed/));
  assert.deepEqual(await tree(second.legacy), identity);
});

test("a copy that fails after the earlier folder went into custody leaves it there, whole, and the next start resumes from it", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  const files = crossDiskFiles(where, { cp: (async () => { throw new Error("disk full"); }) as MoveFiles["cp"] });
  await assert.rejects(settleWithConflict(dataDir, { ...where, files }), /disk full/);
  assert.equal(await exists(where.legacy), false, "nothing is renamed back");
  assert.deepEqual(await tree(await custodyFolderOf(where.legacy)), identity);
  assert.deepEqual(await settleWithConflict(dataDir, { ...where, files: crossDiskFiles(where) }), { home: target });
  assert.deepEqual(await tree(target), identity);
  assert.deepEqual(await custodyOf(where.legacy), []);
});

// What the cleanup removes is the custody folder the marker names, and only when it is a real folder beside the
// earlier path with a custody name. A marker is a file: it can say anything, so it is not believed beyond that.

test("a marker that names a folder that is not a custody name removes nothing but the marker's own note", async (t) => {
  const { dataDir, where, target, custody, files, heal } = await moveWithLeftover(t);
  heal();
  const precious = join(where.userHome, "precious");
  await mkdir(precious);
  await writeFile(join(precious, "keep.txt"), "mine");
  for (const named of [precious, join(where.userHome, "reachability.moving-abcd"), join(dataDir, "other.moving-abcd"), join(dataDir, "reachability.moving-xyz")]) {
    await mkdir(named, { recursive: true });
    await writeFile(join(named, "keep.txt"), "mine");
    await writeFile(join(target, MARKER_FILE), JSON.stringify({ from: where.legacy, custody: named }));
    const again = await settleWithConflict(dataDir, { ...where, files });
    assert.equal(again.home, target);
    assert.equal(await readFile(join(named, "keep.txt"), "utf8"), "mine", `${named} is not removed`);
  }
  assert.deepEqual(await tree(custody), identity, "the real custody folder is not the one a forged marker names, so it stays too");
});

test("a custody name that is a link is not removed or followed, and is reported", { skip: process.platform === "win32" }, async (t) => {
  const { dataDir, where, target, custody, files, heal } = await moveWithLeftover(t);
  heal();
  await rm(custody, { recursive: true });
  const outside = `${where.userHome}-outside`;
  await mkdir(outside);
  await writeFile(join(outside, "sentinel.txt"), "not this install's");
  await symlink(outside, custody);
  const again = await settleWithConflict(dataDir, { ...where, files });
  assert.equal(again.home, target);
  assert.equal(again.leftover?.path, custody);
  assert.match(again.leftover?.why ?? "", /not a folder/);
  assert.equal((await lstat(custody)).isSymbolicLink(), true, "the link is still there");
  assert.equal(await readFile(join(outside, "sentinel.txt"), "utf8"), "not this install's");
});

test("a link inside the custody folder is removed as a link: the folder it points to is not followed", { skip: process.platform === "win32" }, async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const outside = `${where.userHome}-outside`;
  await mkdir(outside);
  await writeFile(join(outside, "sentinel.txt"), "not this install's");
  await symlink(outside, join(where.legacy, "escape"));
  const target = await remoteHome(dataDir, where);
  assert.deepEqual(await settleWithConflict(dataDir, { ...where, files: crossDiskFiles(where) }), { home: target });
  assert.deepEqual(await custodyOf(where.legacy), [], "the custody folder is gone");
  assert.equal(await readFile(join(outside, "sentinel.txt"), "utf8"), "not this install's", "what the link pointed to is untouched");
  assert.equal(await readlink(join(target, "escape")), outside, "the copy holds the link, as a link");
});

// --- Making the home: only what this start made is its to take back ---------------------------------------

/** A saved record from another start, put in place just before this start links its own. */
const recordSavedByAnother = (dataDir: string, winner: string): Partial<MoveFiles> => ({
  link: (async (from: string, to: string) => {
    await mkdir(winner, { recursive: true });
    await writeFile(join(winner, MARK), JSON.stringify({ id: "winner-id" }));
    await writeFile(join(dataDir, RECORD), JSON.stringify({ version: 1, home: winner, id: "winner-id" }));
    return link(from, to);
  }) as MoveFiles["link"],
});

test("a folder someone else made at the home just before this start made it is not this start's to remove", async (t) => {
  const { dataDir, root, where } = await bare(t);
  const target = await remoteHome(dataDir, where);
  const winner = join(root, "winner");
  const files = {
    ...recordSavedByAnother(dataDir, winner),
    // Someone else makes the folder between this start's look and its own make.
    mkdir: (async (path: string, options: never) => {
      if (path === target) await mkdir(path, { recursive: true });
      return mkdir(path, options);
    }) as MoveFiles["mkdir"],
  };
  assert.deepEqual(await settleWithConflict(dataDir, { ...where, files }), { home: winner });
  assert.equal(await exists(target), true, "the folder it did not make stays");
});

test("a home that this start made, and then loses the record for, is removed again", async (t) => {
  const { dataDir, root, where } = await bare(t);
  const target = await remoteHome(dataDir, where);
  const winner = join(root, "winner");
  assert.deepEqual(await settleWithConflict(dataDir, { ...where, files: recordSavedByAnother(dataDir, winner) }), { home: winner });
  assert.equal(await exists(target), false, "its own empty folder and mark are gone");
});

test("a folder that cannot be made for the home (not 'already there') refuses the start with a message", async (t) => {
  const { dataDir, where } = await bare(t);
  const target = await remoteHome(dataDir, where);
  const files: Partial<MoveFiles> = {
    mkdir: (async (path: string, options: never) => {
      if (path === target) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return mkdir(path, options);
    }) as MoveFiles["mkdir"],
  };
  await assert.rejects(settleWithConflict(dataDir, { ...where, files }), refused(new RegExp(`could not save where remote access keeps its files[\\s\\S]*${RECORD}`)));
  assert.equal(await exists(join(dataDir, RECORD)), false);
});

// --- The same outcomes as the chmod and symlink tests above, on every platform ----------------------------
//
// A failure is injected through the file seam, so the logic is tested where permissions and links cannot be
// made. The real chmod and symlink tests above stay, on POSIX.

const denied = (code: string) => Object.assign(new Error(`${code}: injected`), { code });

test("a record that cannot be written is refused with a message, and no second identity can follow (injected)", async (t) => {
  const { dataDir, where } = await bare(t);
  const files: Partial<MoveFiles> = {
    writeFile: (async (path: string, data: string, options: never) => {
      if (path.includes(`${RECORD}.tmp-`)) throw denied("EACCES");
      return writeFile(path, data, options);
    }) as MoveFiles["writeFile"],
  };
  await assert.rejects(settleWithConflict(dataDir, { ...where, files }), refused(new RegExp(`could not save where remote access keeps its files[\\s\\S]*${RECORD}[\\s\\S]*the rest of DataConnect works`)));
  assert.equal(await exists(join(dataDir, RECORD)), false);
});

test("a recorded home that cannot be inspected stops the reset: nothing is removed and the record stays (injected)", async (t) => {
  const { dataDir, home, moved } = await recordedInstall(t);
  const files: Partial<MoveFiles> = {
    lstat: ((path: string, options?: never) => (path === home ? Promise.reject(denied("EACCES")) : lstat(path, options))) as MoveFiles["lstat"],
  };
  const where = { ...moved, files };
  const plan = await remoteAccessPlan(dataDir, where);
  assert.equal(plan.blocked, true);
  const skipped: string[] = [];
  assert.deepEqual(await wipeUnderMoveLocks(dataDir, [dataDir], { ...where, skipped }), []);
  assert.equal(skipped.length > 0, true);
  assert.equal(await exists(join(dataDir, RECORD)), true, "the record that names the home is kept");
  assert.equal(await exists(home), true);
});

test("a folder the reset must look at that cannot be listed is not 'absent': nothing is removed (injected)", async (t) => {
  const { dataDir, moved, root } = await recordedInstall(t);
  const unreadable = join(root, "s2", "dataconnect");
  await mkdir(unreadable, { recursive: true });
  const files: Partial<MoveFiles> = {
    readdir: ((path: string, options?: never) => (path === unreadable ? Promise.reject(denied("EACCES")) : readdir(path, options))) as MoveFiles["readdir"],
  };
  const where = { ...moved, files };
  assert.equal((await remoteAccessPlan(dataDir, where)).blocked, true);
  const skipped: string[] = [];
  assert.deepEqual(await wipeUnderMoveLocks(dataDir, [dataDir], { ...where, skipped }), []);
  assert.equal(await exists(join(dataDir, RECORD)), true);
  assert.equal(skipped.length > 0, true);
});

test("a place that fails to read (a loop) does not stop a valid place from winning, and is never removed (injected)", async (t) => {
  const { dataDir, root, where } = await bare(t);
  const dot = await remoteHome(dataDir, { ...where, platform: "darwin" });
  const files: Partial<MoveFiles> = {
    lstat: ((path: string, options?: never) => (path === dot ? Promise.reject(denied("ELOOP")) : lstat(path, options))) as MoveFiles["lstat"],
  };
  const settled = await settleWithConflict(dataDir, { ...where, files });
  assert.equal(settled.home, await stateAt(dataDir, where, join(root, "s")));
  assert.equal(settled.conflict, undefined);
});
