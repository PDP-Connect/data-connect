// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Where the desktop keeps Gozar's state home, and how long that path may be.
//
// Gozar binds two Unix sockets under its home and offers no option to put them elsewhere:
// `<home>/resolver-<12 hex>.sock` and `<home>/attached/att_<16 hex>/control.sock`. macOS limits an
// AF_UNIX path to 103 bytes (sun_path is 104 with its NUL); Linux allows 107. The control socket is
// the longer one, adding 43 bytes, so on macOS the home may be at most 60 bytes. The data folder is
// not short: on macOS it is `/Users/<name>/Library/Application Support/dev.dataconnect/unified`, which
// alone is 59 + len(name) bytes. So the home cannot live under it.
//
// Gozar's home also holds the install's identity keys and setup, which must survive a reboot, so it
// cannot go in a runtime or temporary folder either.
//
// This file imports only Node built-ins, so a test can run it alone on any runner.
import { createHash, randomBytes } from "node:crypto";
import { cp, link, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

/** `/attached/att_<16 hex>/control.sock`: the longest thing Gozar adds under its home. */
export const SOCKET_TAIL_BYTES = Buffer.byteLength("/attached/att_0123456789abcdef/control.sock");

/** The longest AF_UNIX path, in bytes, the system binds. */
export function socketPathLimit(platform: NodeJS.Platform = process.platform): number {
  return platform === "darwin" ? 103 : 107;
}

/** The longest Gozar home, in bytes, that leaves room for every socket inside it. */
export function socketHomeLimit(platform: NodeJS.Platform = process.platform): number {
  return socketPathLimit(platform) - SOCKET_TAIL_BYTES;
}

/** The variable that names a different home when the default one is too long. */
export const REACHABILITY_HOME_ENV = "PDPP_REACHABILITY_HOME";

/** Room a Linux state-folder home must leave under the limit, so a longer account name still fits. */
const SPARE_BYTES = 8;

export type SocketHomeFit = { folder: string; bytes: number; limit: number; fits: boolean };

export function socketHomeFit(home: string, platform: NodeJS.Platform = process.platform): SocketHomeFit {
  const bytes = Buffer.byteLength(home);
  const limit = socketHomeLimit(platform);
  return { folder: home, bytes, limit, fits: bytes <= limit };
}

/** The file operations a move needs; a test replaces them to stop a move partway. */
export type MoveFiles = {
  rename: typeof rename;
  cp: typeof cp;
  rm: typeof rm;
  mkdir: typeof mkdir;
  readFile: typeof readFile;
  writeFile: typeof writeFile;
};
const realFiles: MoveFiles = { rename, cp, rm, mkdir, readFile, writeFile };

export type HomeWhere = {
  env?: NodeJS.ProcessEnv;
  userHome?: string;
  platform?: NodeJS.Platform;
  files?: Partial<MoveFiles>;
  /** How long to wait for another process that is moving the same folder. */
  lockWaitMs?: number;
};

/** The home to start with. `conflict` is set when two sets of files exist and the earlier one was kept. */
export type SettledHome = { home: string; conflict?: { kept: string; other: string } };

const resolved = (path: string) => realpath(path).catch(() => path);
const present = (path: string) => stat(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return false;
  throw error;
});

/**
 * The home for this data folder when nothing is saved yet: short, per account, not under the data
 * folder. `<state folder>/dataconnect/remote-<8 hex>` on Linux when that leaves room to spare, else
 * `~/.dataconnect/remote-<8 hex>`. The hash keeps two data folders of one account apart.
 */
export async function remoteHome(dataDir: string, where: HomeWhere = {}): Promise<string> {
  const platform = where.platform ?? process.platform;
  const env = where.env ?? process.env;
  const account = await resolved(where.userHome ?? homedir());
  const name = `remote-${createHash("sha256").update(dataDir).digest("hex").slice(0, 8)}`;
  if (platform === "linux") {
    const configured = env.XDG_STATE_HOME?.trim();
    const state = await resolved(configured && isAbsolute(configured) ? configured : join(account, ".local", "state"));
    const home = join(state, "dataconnect", name);
    if (Buffer.byteLength(home) + SPARE_BYTES <= socketHomeLimit(platform)) return home;
  }
  // `~/.dataconnect` may be a link to another folder; Gozar refuses a link inside its path.
  return join(await resolved(join(account, ".dataconnect")), name);
}

const MARKER = ".moved-from.json";

// --- Moving an install's identity --------------------------------------------------------------
//
// An earlier version kept Gozar's home at `<data folder>/reachability`. When that path is too long
// for the sockets, the files move to `remoteHome`. The identity inside must never be lost, duplicated
// or silently replaced, even when two starts of the app race. The rules:
//
// 1. One mover at a time: an exclusive lock file (`open` with `wx`) beside the destination, held for
//    the whole move. A dead holder (its pid no longer runs) is taken over; a live one is waited for.
//    After waiting, the state is read again, so the loser of a race adopts the winner's result.
// 2. Copy into a folder private to this process, never into a shared name.
// 3. Check the copy against the original (a digest of every file), publish it by renaming it to the
//    destination, which the lock has just shown to be free, check the published folder again, and
//    only then remove the original. At every instant one complete copy exists.
// 4. A folder already at the destination that this move did not publish (no marker naming the
//    original) is another identity. Keep the original in use and report the conflict; never switch.

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};

type Held = { release: () => Promise<void> };

async function acquireLock(path: string, waitMs: number): Promise<Held> {
  const nonce = randomBytes(8).toString("hex");
  const mine = JSON.stringify({ pid: process.pid, nonce });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const handle = await open(path, "wx", 0o600);
      try { await handle.writeFile(mine); } finally { await handle.close(); }
      return {
        release: async () => {
          // Remove the lock only if it is still ours.
          if ((await readFile(path, "utf8").catch(() => null)) === mine) await rm(path, { force: true });
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const seen = await readFile(path, "utf8").catch(() => null);
    if (seen === null) continue; // released between the open and the read
    let holder: { pid?: unknown } | null = null;
    try { holder = JSON.parse(seen) as { pid?: unknown }; } catch { /* a lock still being written */ }
    const young = holder === null && Date.now() - (await stat(path).then((info) => info.mtimeMs, () => 0)) < 5000;
    const dead = holder !== null && typeof holder.pid === "number" && !alive(holder.pid);
    if (dead || (holder === null && !young)) {
      // Take over a stale lock: move it aside (only one racer's rename succeeds), and put it back if
      // it turns out to be a live lock a faster racer made after our read.
      const aside = `${path}.stale-${nonce}`;
      if (await rename(path, aside).then(() => true, () => false)) {
        if ((await readFile(aside, "utf8").catch(() => null)) === seen) await rm(aside, { force: true });
        else await link(aside, path).then(() => unlink(aside), () => rm(aside, { force: true }));
      }
      continue;
    }
    if (Date.now() > deadline) throw new Error(`Another DataConnect process is moving ${basename(path)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A digest of every file under a folder (path and bytes), apart from the move marker; null if absent. */
async function treeDigest(folder: string): Promise<string | null> {
  const hash = createHash("sha256");
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (prefix === "" && entry.name === MARKER) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { hash.update(`d:${prefix}${entry.name}\0`); await walk(path, `${prefix}${entry.name}/`); }
      else { hash.update(`f:${prefix}${entry.name}\0`); hash.update(createHash("sha256").update(await readFile(path)).digest()); }
    }
  };
  try { await walk(folder, ""); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return hash.digest("hex");
}

/** Whether every file under `part` is under `whole` with the same bytes. */
async function coveredBy(part: string, whole: string): Promise<boolean> {
  const walk = async (dir: string, other: string): Promise<boolean> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const twin = join(other, entry.name);
      if (entry.isDirectory()) {
        if (!(await walk(path, twin))) return false;
      } else {
        const [mine, theirs] = await Promise.all([readFile(path), readFile(twin).catch(() => null)]);
        if (theirs === null || !mine.equals(theirs)) return false;
      }
    }
    return true;
  };
  return walk(part, whole).catch(() => false);
}

async function readMarker(target: string, files: MoveFiles): Promise<{ from?: unknown } | null> {
  return files.readFile(join(target, MARKER), "utf8").then((text) => JSON.parse(text) as { from?: unknown }, () => null);
}

/** One step of the move, with the lock held and the state read fresh. */
async function moveLocked(legacy: string, target: string, files: MoveFiles): Promise<SettledHome> {
  const parent = dirname(target);
  // Whatever staging folders exist now belong to a mover that is gone: the lock is ours.
  for (const name of await readdir(parent).catch(() => [] as string[])) {
    if (name.startsWith(`${basename(target)}.incoming-`)) await files.rm(join(parent, name), { recursive: true, force: true });
  }
  const hasLegacy = await present(legacy);
  const hasTarget = await present(target);
  if (!hasLegacy) {
    if (hasTarget) await files.rm(join(target, MARKER), { force: true });
    return { home: target };
  }
  if (hasTarget) {
    const marker = await readMarker(target, files);
    // The published folder must still hold everything the original holds (a stop partway through
    // removing the original leaves a part of it).
    if (marker?.from !== legacy || !(await coveredBy(legacy, target))) return { home: legacy, conflict: { kept: legacy, other: target } };
    // A move that published and stopped before removing the original: finish it.
    await files.rm(legacy, { recursive: true, force: true });
    await files.rm(join(target, MARKER), { force: true });
    return { home: target };
  }
  const original = await treeDigest(legacy);
  try {
    await files.rename(legacy, target);
    return { home: target };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  const stage = `${target}.incoming-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await files.cp(legacy, stage, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
    if ((await treeDigest(stage)) !== original) throw new Error("The copy of the remote access files differs from the original");
    await files.writeFile(join(stage, MARKER), JSON.stringify({ from: legacy }), { mode: 0o600 });
    await files.rename(stage, target);
  } catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  if ((await treeDigest(target)) !== original) throw new Error("The published remote access files differ from the original");
  await files.rm(legacy, { recursive: true, force: true });
  await files.rm(join(target, MARKER), { force: true });
  return { home: target };
}

async function moveState(legacy: string, target: string, files: MoveFiles, waitMs: number): Promise<SettledHome> {
  await files.mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const lock = await acquireLock(`${target}.lock`, waitMs);
  try { return await moveLocked(legacy, target, files); } finally { await lock.release(); }
}

/**
 * The home to start Gozar with, moving an earlier install's state there first when it must move.
 *
 * - `PDPP_REACHABILITY_HOME`, when set, is the owner's own choice.
 * - State an earlier version saved at `<data folder>/reachability` stays there when that path is
 *   short enough. When it is not, it moves to `remoteHome`, keeping its identity (see above).
 * - Otherwise `remoteHome`.
 *
 * The caller checks the result with `socketHomeFit`; a home that is still too long is a real limit.
 */
export async function settleDesktopGozarHome(dataDir: string, where: HomeWhere = {}): Promise<SettledHome> {
  const chosen = (where.env ?? process.env)[REACHABILITY_HOME_ENV]?.trim();
  if (chosen) return { home: chosen };
  const platform = where.platform ?? process.platform;
  const legacy = join(dataDir, "reachability");
  const files = { ...realFiles, ...where.files };
  const waitMs = where.lockWaitMs ?? 30_000;
  const target = await remoteHome(dataDir, where);
  if (await present(legacy)) {
    if (socketHomeFit(legacy, platform).fits) return { home: legacy };
    return moveState(legacy, target, files, waitMs);
  }
  // No earlier folder. A leftover marker means a move stopped after removing it; clear it under the lock.
  if (await present(join(target, MARKER))) return moveState(legacy, target, files, waitMs);
  return { home: target };
}
