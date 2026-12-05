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
import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, isAbsolute, join, sep } from "node:path";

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
/**
 * Entries that are not files or folders to keep: the Unix sockets Gozar binds under its home
 * (`resolver-<id>.sock`, `attached/<id>/control.sock`), and any other special file. A socket left behind
 * by a stopped app holds no state, and `readFile` and `cp` both refuse it.
 */
const special = (entry: { isDirectory: () => boolean; isFile: () => boolean; isSymbolicLink: () => boolean }) =>
  !entry.isDirectory() && !entry.isFile() && !entry.isSymbolicLink();

/** A file, or a folder with something in it. An empty folder is free: publishing may take its place. */
const occupied = (path: string) => stat(path).then(
  // The folder can go between the stat and the read (another start finished the move): then it is not there.
  async (info) => !info.isDirectory() || (await readdir(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })).length > 0,
  (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  },
);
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
  const { state, dot } = await homeCandidates(dataDir, where);
  if (platform === "linux" && Buffer.byteLength(state) + SPARE_BYTES <= socketHomeLimit(platform)) return state;
  return dot;
}

/**
 * Both places `remoteHome` may choose for this data folder: the state folder's (used on Linux only)
 * and the account's `~/.dataconnect`. The name is a hash of the data folder's real path, so a link to the
 * folder and the folder itself name one home.
 */
async function homeCandidates(dataDir: string, where: HomeWhere): Promise<{ state: string; dot: string }> {
  const env = where.env ?? process.env;
  const account = await resolved(where.userHome ?? homedir());
  const name = `remote-${createHash("sha256").update(await resolved(dataDir)).digest("hex").slice(0, 8)}`;
  // `~/.dataconnect` may be a link to another folder; Gozar refuses a link inside its path.
  const dot = join(await resolved(join(account, ".dataconnect")), name);
  const configured = env.XDG_STATE_HOME?.trim();
  const state = await resolved(configured && isAbsolute(configured) ? configured : join(account, ".local", "state"));
  return { state: join(state, "dataconnect", name), dot };
}

const MARKER = ".moved-from.json";

// --- Moving an install's identity --------------------------------------------------------------
//
// An earlier version kept Gozar's home at `<data folder>/reachability`. When that path is too long
// for the sockets, the files move to `remoteHome`. The identity inside must never be lost, duplicated
// or silently replaced, even when two starts of the app race. The rules:
//
// 1. One mover at a time: an exclusive SQLite transaction on a small lock database beside the
//    destination, held for the whole move. SQLite takes the operating system's own file lock, which
//    the system releases when the holder stops for any reason. So there is no stale-lock test and
//    nobody ever deletes another mover's lock; a crashed holder simply stops holding it. A waiting
//    start reads the state again once it holds the lock, and adopts the winner's result. The lock
//    file stays in place afterwards (removing it would let two movers lock two different files).
// 2. Copy into a folder private to this process, never into a shared name. Because the lock is
//    exclusive, any `.incoming-*` folder found once it is held belongs to a mover that is gone.
// 3. Check the copy against the original (a digest of every file), check once more under the lock
//    that the destination is still free, publish by renaming the copy to it, check the published
//    folder again, and only then remove the original. At every instant one complete copy exists.
// 4. A folder at the destination that this move did not publish and that is not the same files as
//    the original (no marker naming it, and a different digest) is another identity. Keep the
//    original in use and report the conflict; never switch.

type Held = { release: () => void };

const busy = (error: unknown) => {
  const { errcode, message } = error as { errcode?: number; message?: string };
  return errcode === 5 || errcode === 6 || /database (table )?is locked/i.test(message ?? "");
};

async function acquireLock(path: string, waitMs: number): Promise<Held> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout = 0"); // wait here, with the event loop free, not inside SQLite
      db.exec("BEGIN EXCLUSIVE");
      return { release: () => { try { db.exec("ROLLBACK"); } finally { db.close(); } } };
    } catch (error) {
      db.close();
      if (!busy(error)) throw error;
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
      if (special(entry)) continue;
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
      if (special(entry)) continue;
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

/**
 * Both folders exist. The one at `target` is ours when a marker names `legacy` and it still holds
 * everything `legacy` holds (a stop partway through removing the original leaves a part of it), or
 * when it is the same files as `legacy` outright. Then finish the move. Anything else is another
 * identity: keep `legacy`.
 */
async function reconcile(legacy: string, target: string, files: MoveFiles): Promise<SettledHome> {
  const marker = await readMarker(target, files);
  const ours = (marker?.from === legacy && (await coveredBy(legacy, target))) || (await treeDigest(target)) === (await treeDigest(legacy));
  if (!ours) return { home: legacy, conflict: { kept: legacy, other: target } };
  await files.rm(legacy, { recursive: true, force: true });
  await files.rm(join(target, MARKER), { force: true });
  return { home: target };
}

/** One step of the move, with the lock held and the state read fresh. */
async function moveLocked(legacy: string, target: string, files: MoveFiles): Promise<SettledHome> {
  const parent = dirname(target);
  // The lock is exclusive and the system frees it when a mover stops, so any staging folder here
  // belongs to a mover that is gone.
  for (const name of await readdir(parent).catch(() => [] as string[])) {
    if (name.startsWith(`${basename(target)}.incoming-`)) await files.rm(join(parent, name), { recursive: true, force: true });
  }
  // An empty earlier folder (recreated after a move finished, say) holds no identity.
  const hasLegacy = await occupied(legacy);
  const hasTarget = await occupied(target);
  if (!hasLegacy) {
    if (hasTarget) await files.rm(join(target, MARKER), { force: true });
    return { home: target };
  }
  if (hasTarget) return reconcile(legacy, target, files);
  const original = await treeDigest(legacy);
  // Look again just before publishing, still under the lock. Rename replaces an empty folder, which
  // is fine, and refuses one with files in it, which is an error; this check turns the second case
  // into the same kept-original conflict as a folder found at the start.
  const stillFree = async () => !(await occupied(target));
  // Windows will not rename onto an existing folder, even an empty one, so clear an empty one first.
  // `rmdir` refuses a folder with anything in it, so this can never remove files.
  const clearEmpty = () => rmdir(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  try {
    if (!(await stillFree())) return reconcile(legacy, target, files);
    await clearEmpty();
    await files.rename(legacy, target);
    return { home: target };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  const stage = `${target}.incoming-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    // Sockets are not copied (see `special`); the digest check below skips them on both sides.
    const filter = async (source: string) => !special(await lstat(source));
    await files.cp(legacy, stage, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true, filter });
    if ((await treeDigest(stage)) !== original) throw new Error("The copy of the remote access files differs from the original");
    await files.writeFile(join(stage, MARKER), JSON.stringify({ from: legacy }), { mode: 0o600 });
    if (!(await stillFree())) {
      await rm(stage, { recursive: true, force: true });
      return reconcile(legacy, target, files);
    }
    await clearEmpty();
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

/** The lock file beside a home. It is never removed: see rule 1 above. */
export const moveLockPath = (home: string) => `${home}.lock`;

/**
 * Run `work` holding the exclusive lock beside `home`: the one a move takes, and the one a reset
 * takes before it wipes the home. Waits up to `waitMs` for a holder, then throws "Another DataConnect
 * process is moving <name>". The lock file is created if missing and never removed, so every process
 * that ever locks this home locks the same file.
 */
export async function withMoveLock<T>(home: string, work: () => Promise<T>, waitMs = 30_000): Promise<T> {
  await mkdir(dirname(home), { recursive: true, mode: 0o700 });
  const lock = await acquireLock(moveLockPath(home), waitMs);
  try { return await work(); } finally { lock.release(); }
}

async function moveState(legacy: string, target: string, files: MoveFiles, waitMs: number): Promise<SettledHome> {
  return withMoveLock(target, () => moveLocked(legacy, target, files), waitMs);
}

// --- Resetting ----------------------------------------------------------------------------------
//
// A reset (`scripts/fresh-start.sh`, through `fresh-start-wipe.mjs`) must never wipe under a live
// move, and a move can start at any moment, before any destination or staging folder exists. So the
// reset takes the move lock of every home this install may use FIRST, before it looks at or removes
// anything, and does the whole wipe while holding them. The lock files are never removed.

/** The homes this install may use, where a mover may hold a lock: the ones to lock before a reset. */
async function homesToLock(dataDir: string, where: HomeWhere): Promise<string[]> {
  const { state, dot } = await homeCandidates(dataDir, where);
  return [...new Set([dot, ...((where.platform ?? process.platform) === "linux" ? [state] : [])])].sort();
}

/** Every place an install's remote access home may be, on any system: the ones a reset removes. */
async function homesToRemove(dataDir: string, where: HomeWhere): Promise<string[]> {
  const { state, dot } = await homeCandidates(dataDir, where);
  return [...new Set([dot, state])].sort();
}

/**
 * A home an owner chose with `PDPP_REACHABILITY_HOME` may be a folder the app did not create, and the
 * app's own entry names are generic (`setup`, `identities`), so a reset never removes anything inside it.
 * This is its real path when it exists, so overlaps are compared on real paths; null otherwise.
 */
async function chosenHome(where: HomeWhere): Promise<string | null> {
  const chosen = (where.env ?? process.env)[REACHABILITY_HOME_ENV]?.trim();
  if (!chosen || !isAbsolute(chosen)) return null;
  return realpath(chosen).catch(() => null);
}

/** A path with its parents resolved, even when the path itself (or some of its parents) does not exist yet. A link at the end is kept, not followed. */
async function canonical(path: string): Promise<string> {
  const parent = dirname(path);
  return parent === path ? path : join(await canonical(parent).then((p) => realpath(p).catch(() => p)), basename(path));
}

const inside = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);

/** A home and its half-finished copies (`<home>.incoming-*`): real folders only, never a link or a file. */
async function homeFolders(home: string): Promise<string[]> {
  const parent = dirname(home);
  const names = [basename(home), ...(await readdir(parent).catch(() => [] as string[])).filter((name) => name.startsWith(`${basename(home)}.incoming-`))];
  const found: string[] = [];
  for (const name of names) {
    const path = join(parent, name);
    if ((await lstat(path).catch(() => null))?.isDirectory()) found.push(path);
  }
  return found;
}

export type ResetPlan = { remove: string[]; notes: string[] };

/** Remove `path` except `keep`, which may be the path, inside it or outside it. Compared on real paths; a link inside is removed as a link, never followed. */
async function removeAround(path: string, keep: string | null, remove: (path: string) => Promise<void>): Promise<void> {
  const here = await canonical(path);
  if (keep === null || !inside(keep, here) && !inside(here, keep)) return remove(path);
  if (inside(here, keep)) return; // the path is the hand-set home, or inside it
  // The hand-set home is inside this path: remove everything around it, and keep the folders that lead to it.
  const info = await lstat(path).catch(() => null);
  if (!info?.isDirectory()) return remove(path);
  for (const name of await readdir(path)) await removeAround(join(path, name), keep, remove);
}

/**
 * What a reset would remove of remote access files, for its preview, and what it leaves and why. Reads
 * only; takes no lock. The hand-set home (if any) is never removed, nor is anything inside it.
 */
export async function remoteAccessPlan(dataDir: string, where: HomeWhere = {}): Promise<ResetPlan> {
  const [homes, keep] = await Promise.all([homesToRemove(dataDir, where), chosenHome(where)]);
  const remove: string[] = [];
  for (const path of (await Promise.all(homes.map(homeFolders))).flat()) {
    if (keep === null || !inside(await canonical(path), keep)) remove.push(path);
  }
  const notes = keep === null ? [] : [
    `${keep} was set by hand (PDPP_REACHABILITY_HOME): left alone, nothing inside it is removed, even where it sits inside a folder this reset removes. To clear it, delete it yourself.`,
  ];
  return { remove, notes };
}

async function holding<T>(homes: string[], work: () => Promise<T>, waitMs: number): Promise<T> {
  const [first, ...rest] = homes;
  return first === undefined ? work() : withMoveLock(first, () => holding(rest, work, waitMs), waitMs);
}

/**
 * Wipe for a reset: take the move lock of every home first (waiting up to `waitMs` each, then throwing
 * "Another DataConnect process is moving <name>" with nothing removed), then, holding them all, remove
 * the remote access folders and every path in `paths`. Returns what was removed.
 */
export async function wipeUnderMoveLocks(dataDir: string, paths: string[], where: HomeWhere & { waitMs?: number } = {}): Promise<string[]> {
  const waitMs = where.waitMs ?? 30_000;
  const removed: string[] = [];
  let attempting: string | null = null;
  try {
    return await holding(await homesToLock(dataDir, where), async () => {
      const keep = await chosenHome(where);
      const remove = async (path: string) => {
        attempting = path;
        await rm(path, { recursive: true, force: true });
        attempting = null;
        removed.push(path);
      };
      const roots = [...(await homesToRemove(dataDir, where).then((homes) => Promise.all(homes.map(homeFolders)))).flat(), ...paths];
      for (const path of roots) {
        if (await lstat(path).then(() => true, () => false)) await removeAround(path, keep, remove);
      }
      return removed;
    }, waitMs);
  } catch (error) {
    // What was removed before the failure, and the remove that failed: it may have removed part of its tree.
    if (error instanceof Error) Object.assign(error, { removed, failedAt: attempting });
    throw error;
  }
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
  if (await occupied(legacy)) {
    if (socketHomeFit(legacy, platform).fits) return { home: legacy };
    return moveState(legacy, target, files, waitMs);
  }
  // No earlier folder. A leftover marker means a move stopped after removing it; clear it under the lock.
  if (await present(join(target, MARKER))) return moveState(legacy, target, files, waitMs);
  return { home: target };
}
