// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Where the desktop keeps Gozar's state home.
//
// Gozar keeps its sockets in its own socket folder, not under this home, and refuses a socket folder
// whose path is too long itself; this file does not check the home's length for that. The placement
// below still prefers a short home outside the data folder, because installs have recorded homes
// chosen by that rule and must find them again. `socketHomeFit` and `socketHomeLimit` serve only that
// placement and the move of an earlier install's folder.
//
// Gozar's home also holds the install's identity keys and setup, which must survive a reboot, so it
// cannot go in a runtime or temporary folder.
//
// This file and the one it imports use only Node built-ins, so a test can run it alone on any runner.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { refuseRealHomeInTests } from "../real-home-guard.ts";

/** `/attached/att_<16 hex>/control.sock`: the room the placement rule leaves under a home. */
export const SOCKET_TAIL_BYTES = Buffer.byteLength("/attached/att_0123456789abcdef/control.sock");

/** The longest AF_UNIX path, in bytes, the system binds. */
export function socketPathLimit(platform: NodeJS.Platform = process.platform): number {
  return platform === "darwin" ? 103 : 107;
}

/** The longest home, in bytes, the placement rule chooses. */
export function socketHomeLimit(platform: NodeJS.Platform = process.platform): number {
  return socketPathLimit(platform) - SOCKET_TAIL_BYTES;
}

/** The variable that names a different home. */
export const REACHABILITY_HOME_ENV = "PDPP_REACHABILITY_HOME";
/** The `code` of the error a start throws for a hand-set home it cannot use. */
export const HOME_UNUSABLE = "reachability_home_unusable";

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
  link: typeof link;
  rename: typeof rename;
  /** Copies a folder tree (see `copyTreeSynced`); `filter` says which entries to copy. */
  cp: (from: string, to: string, options: { filter: (source: string) => Promise<boolean> }) => Promise<void>;
  rm: typeof rm;
  mkdir: typeof mkdir;
  readFile: typeof readFile;
  writeFile: typeof writeFile;
  /** How a path is looked at, and a folder listed, when a start or a reset decides what is there. */
  lstat: typeof lstat;
  readdir: typeof readdir;
  chmod: typeof chmod;
};
/** How a path is resolved to where it really is. */
type RealPath = (path: string) => Promise<string>;
const realFiles: MoveFiles = { link, rename, cp: copyTreeSynced, rm, mkdir, readFile, writeFile, lstat, readdir, chmod };
const filesOf = (where: { files?: Partial<MoveFiles> }): MoveFiles => ({ ...realFiles, ...where.files });

export type HomeWhere = {
  env?: NodeJS.ProcessEnv;
  userHome?: string;
  platform?: NodeJS.Platform;
  files?: Partial<MoveFiles>;
  /** How long to wait for another process that is moving the same folder. */
  lockWaitMs?: number;
  /** A reset's one followed lookup of a path: its identity (two spellings of one folder give one answer) and whether it is a folder. Default: one stat, device and inode. A test seam. */
  identify?: Identify;
  /** How a path is resolved to where it really is. Default: `realpath`. A test seam, for made-up accounts: on macOS and Windows `/home` is a real place, so a made-up path under it would resolve somewhere else. */
  realpath?: RealPath;
  /** A reset adds here each folder it left in place because it could not be checked against the hand-set home. */
  skipped?: string[];
};

/** What a folder is, apart from how it is spelled: on a case-insensitive volume `Data` and `data` are one folder. */
export type Identify = (path: string) => Promise<{ id: string; isFolder: boolean }>;
/**
 * The identity of a stat result. A device or inode of 0 is an identity the platform cannot supply: it
 * throws, so that two such folders are never "the same" and the folder is left in place.
 */
export function identityOf(info: { dev: bigint; ino: bigint }): string {
  if (info.dev === 0n || info.ino === 0n) throw new Error("this file system gives no folder identity");
  return `${info.dev}:${info.ino}`;
}
const fileIdentity: Identify = async (path) => {
  const info = await stat(path, { bigint: true });
  return { id: identityOf(info), isFolder: info.isDirectory() };
};

/** Something a finished move could not clean up, with the cause and the path that blocked it. */
export type Leftover = { path: string; why: string };

/** The home to start with. `conflict` is set when two sets of files exist and the earlier one was kept. */
export type SettledHome = {
  /** The home in use: the one the result names is always the authoritative copy. */
  home: string;
  conflict?: { kept: string; other: string };
  /** What a move left behind that could not be removed (the earlier folder, or its marker), and why. The home above is the one in use. It is tried again at the next start. */
  leftover?: Leftover;
};

/**
 * The real path of `path`, even when it or some folders in it are gone: the nearest folder that exists is
 * resolved and the rest is joined back, so a link above a missing folder cannot give it a second spelling.
 */
const resolved = async (path: string, real: RealPath = realpath): Promise<string> => {
  try { return await real(path); } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path || !isAbsolute(path)) return path;
    return join(await resolved(parent, real), basename(path));
  }
};
/**
 * Entries that are not files or folders to keep: the Unix sockets Gozar binds under its home
 * (`resolver-<id>.sock`, `attached/<id>/control.sock`), and any other special file. A socket left behind
 * by a stopped app holds no state, and `readFile` and `cp` both refuse it.
 */
const special = (entry: { isDirectory: () => boolean; isFile: () => boolean; isSymbolicLink: () => boolean }) =>
  !entry.isDirectory() && !entry.isFile() && !entry.isSymbolicLink();

/** The file, in `<data folder>/reachability`, with the way of remote access that the owner chose (`RemoteAccessRoute`). */
export const CHOSEN_WAY_FILE = "remote-access-way.json";
const isChosenWay = (name: string) => name === CHOSEN_WAY_FILE || name.startsWith(`${CHOSEN_WAY_FILE}.`);

/** A file, or a folder with something in it. An empty folder is free: publishing may take its place. */
const occupied = (path: string, ignored: (name: string) => boolean = () => false) => stat(path).then(
  // The folder can go between the stat and the read (another start finished the move): then it is not there.
  // The ownership mark (see `OWNER_MARK`) is ours, not state: a folder with only that in it is free.
  async (info) => !info.isDirectory() || (await readdir(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })).filter((name) => name !== OWNER_MARK && !ignored(name)).length > 0,
  (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  },
);
/** Whether an earlier version's files are at the earlier path. The owner's chosen way is in the same folder and in use, so it does not count. */
const earlierFiles = (legacy: string) => occupied(legacy, isChosenWay);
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
  // The state folder is the first choice on Linux. Take the first place that fits with room to spare,
  // else the first that fits at all; when none fits, the account's own is the one reported as too long.
  const places = platform === "linux" ? [state, dot] : [dot];
  const limit = socketHomeLimit(platform);
  return places.find((place) => Buffer.byteLength(place) + SPARE_BYTES <= limit) ?? places.find((place) => Buffer.byteLength(place) <= limit) ?? dot;
}

/**
 * Both places `remoteHome` may choose for this data folder: the state folder's (used on Linux only)
 * and the account's `~/.dataconnect`. The name is a hash of the data folder's real path, so a link to the
 * folder and the folder itself name one home.
 */
async function homeCandidates(dataDir: string, where: HomeWhere): Promise<{ state: string; dot: string }> {
  const env = where.env ?? process.env;
  const account = await resolved(where.userHome ?? homedir(), where.realpath);
  // Made absolute first: a relative spelling must name the same home as the same folder written in full.
  const name = `remote-${createHash("sha256").update(await resolved(resolve(dataDir), where.realpath)).digest("hex").slice(0, 8)}`;
  // `~/.dataconnect` may be a link to another folder; Gozar refuses a link inside its path.
  const dot = join(await resolved(join(account, ".dataconnect"), where.realpath), name);
  const configured = env.XDG_STATE_HOME?.trim();
  const state = await resolved(configured && isAbsolute(configured) ? configured : join(account, ".local", "state"), where.realpath);
  const places = { state: join(state, "dataconnect", name), dot };
  // A caller that names the account's home has chosen it; only the default can be the real one by accident.
  if (where.userHome === undefined) Object.values(places).forEach((place) => refuseRealHomeInTests(place));
  return places;
}

const MARKER = ".moved-from.json";
/** Inside a recorded home: the id the record holds. A reset removes a recorded home only when this matches. */
const OWNER_MARK = ".dataconnect-owner.json";

/** What is at a place the home may be: a real folder with files in it, a real folder with none, or something that cannot be used (a file, a link, a path that fails to read). */
type Place = "files" | "free" | "unusable";

async function placeOf(path: string, where: HomeWhere): Promise<Place> {
  const { lstat, readdir } = filesOf(where);
  try {
    const info = await lstat(path);
    if (!info.isDirectory()) return "unusable";
    return (await readdir(path)).filter((name) => name !== OWNER_MARK).length > 0 ? "files" : "free";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "free" : "unusable";
  }
}

/** A start that must not go on: the owner has to put something right first. `code` is HOME_UNUSABLE, so the host refuses remote access with this text. */
const mustFix = (message: string) => Object.assign(new Error(message), { code: HOME_UNUSABLE });

// --- Where the home is: one record in the data folder ---------------------------------------------
//
// Which of the places `remoteHome` offers is the default depends on settings that can change between
// starts (the state folder variable, the account's name), and an identity saved somewhere else would
// then be outside every place that is looked at, so a second one would start. So the data folder, which
// belongs to this install and moves with it, records where the home is, and it is read first. The places
// `remoteHome` offers are looked at only when nothing is recorded. A recorded home that is gone, or
// cannot be used, is never replaced silently: the start is refused, with what to do.
//
// The move marker (`.moved-from.json`) cannot carry this: it lives inside the new home and is removed
// when a move ends. A reset removes the data folder, so it removes the record with it.

export const HOME_RECORD = "reachability-home.json";
const recordPath = (dataDir: string) => join(dataDir, HOME_RECORD);

type Recorded = { home: string; id: string };

/** The record: null when there is none, "unreadable" when it could not be read, "corrupt" when it is not a record. */
async function loadRecord(dataDir: string): Promise<Recorded | null | "unreadable" | "corrupt"> {
  let text: string;
  try { text = await readFile(recordPath(dataDir), "utf8"); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
  let parsed: { home?: unknown; id?: unknown } = {};
  try { parsed = JSON.parse(text) as typeof parsed; } catch { return "corrupt"; }
  return typeof parsed.home === "string" && isAbsolute(parsed.home) && typeof parsed.id === "string" && parsed.id !== "" ? { home: parsed.home, id: parsed.id } : "corrupt";
}

async function readRecord(dataDir: string): Promise<Recorded | null> {
  const found = await loadRecord(dataDir);
  if (found === "unreadable") throw mustFix(`DataConnect cannot read the file that says where remote access keeps its files (${recordPath(dataDir)}). Restore it, or delete it and start DataConnect again: it then looks in the usual places.`);
  if (found === "corrupt") throw mustFix(`The file that says where remote access keeps its files (${recordPath(dataDir)}) is not readable. Restore it, or delete it and start DataConnect again: it then looks in the usual places.`);
  return found;
}

/** Why a folder must never be a remote access home, a place a reset would remove recursively: null when it may be. */
async function recklessHome(home: string, dataDir: string, where: HomeWhere): Promise<string | null> {
  if (!isAbsolute(home)) return "is not an absolute path";
  const real = await resolved(home, where.realpath);
  if (dirname(real) === real) return "is a root folder";
  const holds = (outer: string, inner: string) => { const path = relative(outer, inner); return path === "" || (!path.startsWith("..") && !isAbsolute(path)); };
  const account = await resolved(where.userHome ?? homedir(), where.realpath);
  if (holds(real, account)) return real === account ? "is the account's own home folder" : "holds the account's home folder";
  if (holds(real, await resolved(dataDir, where.realpath))) return "holds the data folder";
  return null;
}

/** Whether a recorded home is the folder this install made: "ours" only when its mark holds the record's id. */
async function ownership(home: string, id: string, where: HomeWhere): Promise<"ours" | "absent" | "not-ours" | "uninspectable"> {
  const { lstat, readFile } = filesOf(where);
  try {
    const info = await lstat(home);
    if (!info.isDirectory()) return "not-ours";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "uninspectable";
  }
  try {
    return (JSON.parse(await readFile(join(home, OWNER_MARK), "utf8")) as { id?: unknown }).id === id ? "ours" : "not-ours";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === undefined || code === "ENOENT" ? "not-ours" : "uninspectable"; // no mark, or one that is not JSON, is not ours
  }
}

/**
 * Where this install's remote access home is when nothing is recorded: an identity already saved at
 * either of the places `remoteHome` offers is used, never a second one started at the other. Found at
 * both, it is a conflict: the default place is kept, and nothing is removed. A place that cannot be
 * used (a file or a link where the folder would be, a path that fails to read) is skipped, so a valid
 * sibling still wins; when none can be used the start is refused.
 */
async function whereIdentityIs(dataDir: string, where: HomeWhere, moving: boolean): Promise<{ target: string } | SettledHome> {
  const { state, dot } = await homeCandidates(dataDir, where);
  const places = (where.platform ?? process.platform) === "linux" ? [state, dot] : [dot];
  const preferred = await remoteHome(dataDir, where);
  const ordered = [preferred, ...places.filter((place) => place !== preferred)];
  const found = await Promise.all(ordered.map(async (place) => ({ place, state: await placeOf(place, where) })));
  const usable = found.filter((entry) => entry.state !== "unusable");
  // An earlier folder that must move goes to the default place when no identity is saved anywhere: if that
  // place is unusable, the move itself keeps the earlier folder and reports it (see `moveLocked`).
  if (moving && !usable.some((entry) => entry.state === "files")) return { target: preferred };
  if (usable.length === 0) {
    throw mustFix(`DataConnect cannot use any of the places it keeps remote access files (${ordered.join(", ")}): something that is not a folder, or a path that cannot be read, is in the way. Remove it, or set ${REACHABILITY_HOME_ENV} to a folder you choose, then start DataConnect again.`);
  }
  const holding = usable.filter((entry) => entry.state === "files");
  if (holding.length === 0) return { target: (usable[0] as { place: string }).place };
  const [kept, other] = holding;
  return kept === undefined || other === undefined ? { target: (kept ?? (usable[0] as { place: string })).place } : { home: kept.place, conflict: { kept: kept.place, other: other.place } };
}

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
// 3. Take custody first (see "Custody" below): across disks, rename the earlier folder to a name of its own,
//    copy from it, check the copy against it (a digest of every file), check once more under the lock
//    that the destination is still free, publish by renaming the copy to it, check the published
//    folder again, and only then remove the folder in custody. At every instant one complete copy exists.
// 4. A folder at the destination that no move of ours published is another identity. Keep the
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
export async function treeDigest(folder: string): Promise<string | null> {
  const hash = createHash("sha256");
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (prefix === "" && (entry.name === MARKER || entry.name === OWNER_MARK)) continue;
      if (special(entry)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { hash.update(`d:${prefix}${entry.name}\0`); await walk(path, `${prefix}${entry.name}/`); }
      else if (entry.isSymbolicLink()) hash.update(`l:${prefix}${entry.name}\0${await readlink(path)}\0`); // a link is what it says, never what it leads to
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
      } else if (entry.isSymbolicLink()) {
        if ((await readlink(twin).catch(() => null)) !== (await readlink(path))) return false;
      } else {
        const [mine, theirs] = await Promise.all([readFile(path), readFile(twin).catch(() => null)]);
        if (theirs === null || !mine.equals(theirs)) return false;
      }
    }
    return true;
  };
  return walk(part, whole).catch(() => false);
}

/** Whether something is at `path` that is not a real folder: a link (to anywhere, even back to the earlier folder) or a file. */
const notAFolder = (path: string) => lstat(path).then((info) => !info.isDirectory(), (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return false;
  throw error;
});

/**
 * The marker a cross-disk move leaves in the new home until the earlier folder is gone: `from` is the earlier
 * folder's path, and `custody` the folder the move renamed it to (see `custodyFolders`).
 */
type Marker = { from?: unknown; custody?: unknown; custodyId?: unknown; published?: unknown; mode?: unknown };

async function readMarker(target: string, files: MoveFiles): Promise<Marker | null> {
  return files.readFile(join(target, MARKER), "utf8").then((text) => JSON.parse(text) as Marker, () => null);
}

// --- Custody: the earlier folder is renamed before it is copied ------------------------------------------------
//
// A move across disks first renames the earlier folder to a name of its own beside it, `<name>.moving-<random>`
// (a rename in one parent never crosses disks, so it is atomic). The copy is made from that folder. The marker in
// the copy records the custody name, the custody folder's device and inode (taken right after the rename), and the
// published folder's device and inode and the digest of its files. After the copy is published and the home is
// recorded, cleanup removes the folder the marker names, only while it is still a real folder with that device and
// inode: never the earlier path, which is empty from the rename on, so whatever appears there later (another
// folder, a link, a mount) is never touched. Nothing is inferred from a path and a guess about what it holds.
// A move is never undone by renaming back (a rename could replace a folder that appeared at the earlier path in
// the meantime): one that stopped before it published resumes from the custody folder; one that stopped after it
// published is resumed only when the marker proves the folder at the new home is the copy it published, else both
// folders are left as they are and the start is refused.

const CUSTODY = ".moving-";

const isCustodyName = (name: string, legacy: string) => {
  const prefix = `${basename(legacy)}${CUSTODY}`;
  return name.startsWith(prefix) && /^[0-9a-f]+$/.test(name.slice(prefix.length));
};

/** The real folders beside `legacy` that are in the custody of a move: named `<name>.moving-<hex>`. */
async function custodyFolders(legacy: string, files: MoveFiles): Promise<string[]> {
  const parent = dirname(legacy);
  const found: string[] = [];
  for (const name of await files.readdir(parent).catch(() => [] as string[])) {
    if (!isCustodyName(name, legacy)) continue;
    const info = await files.lstat(join(parent, name)).catch(() => null);
    if (info?.isDirectory()) found.push(join(parent, name));
  }
  return found.sort();
}

/** The custody folder a marker names, only when it is a sibling of `legacy` with a custody name: a marker cannot point anywhere else. */
function custodyNamed(marker: Marker | null, legacy: string): string | null {
  const { custody } = marker ?? {};
  return typeof custody === "string" && dirname(custody) === dirname(legacy) && isCustodyName(basename(custody), legacy) ? custody : null;
}

/**
 * What was verified at the destination: the real folder's device and inode, and whom its marker
 * names. Something outside the app's lock can replace the folder after it was checked, so the check
 * is made again, against this, before the move is called done.
 */
type Seal = { id: string; from: unknown };

/** The destination's folder identity (one `lstat`: a link or a file is no folder), or null. */
async function folderId(target: string): Promise<string | null> {
  const info = await lstat(target, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return info?.isDirectory() ? identityOf(info) : null;
}

/**
 * Whether the destination is still the folder that was sealed: the same marker, and a real folder with
 * the same device and inode. The identity is read LAST: a folder swapped in after the marker was read
 * is caught by it, where a marker read after the identity would have come from the replacement.
 */
async function stillSealed(target: string, seal: Seal, files: MoveFiles): Promise<boolean> {
  try {
    if ((await readMarker(target, files))?.from !== seal.from) return false;
    return (await folderId(target)) === seal.id;
  } catch {
    return false; // what cannot be checked is not the verified copy
  }
}

/**
 * Rename a folder of the move (into custody, or into place). A folder another process has open (an indexer, a start reading it
 * before it waited for the lock) cannot be renamed on Windows for a moment: that is retried briefly, and only for
 * the errors that mean "in use" (EBUSY, and EPERM on Windows). Any other failure, such as a folder macOS will not
 * rename because its owner cannot write to it, is final at the first try.
 */
async function renameRetrying(from: string, to: string, files: MoveFiles): Promise<void> {
  const delays = [25, 50, 100, 200, 400, 800];
  for (let attempt = 0; ; attempt += 1) {
    try { return await files.rename(from, to); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const inUse = code === "EBUSY" || (code === "EPERM" && process.platform === "win32");
      const delay = delays[attempt];
      if (!inUse || delay === undefined) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/** What the marker holds about the folder the move published: its device and inode, and the digest of its files. */
type Published = { id?: unknown; digest?: unknown };

/** A start that cannot tell which of two folders is the copy its own move made refuses, and changes nothing. */
const unprovable = (custody: string, target: string, legacy: string) =>
  mustFix(`DataConnect found remote access files at ${target} that it cannot prove are the copy its own move made, and the earlier files are in ${custody}. Nothing was changed or removed. Keep only the folder you want (rename ${custody} back to ${legacy}, or remove it if ${target} is the one you want), then start DataConnect again.`);

/**
 * Whether the folder at the new home is the copy this move published, proved by what the marker recorded when it
 * was published: the folder's device and inode, the digest of its files, and the device and inode of the custody
 * folder; and it must still cover the custody folder, with the same marker, the identity read last. Any field
 * missing or different is "not proved".
 */
async function publishedIsOurs(custody: string, target: string, marker: Marker | null, files: MoveFiles): Promise<boolean> {
  const published = (marker?.published ?? null) as Published | null;
  if (typeof published?.id !== "string" || typeof published.digest !== "string" || typeof marker?.custodyId !== "string") return false;
  try {
    const id = await folderId(target);
    if (id === null || id !== published.id) return false;
    if ((await treeDigest(target)) !== published.digest) return false;
    const info = await files.lstat(custody, { bigint: true });
    if (!info.isDirectory() || identityOf(info) !== marker.custodyId) return false;
    if (!(await coveredBy(custody, target))) return false;
    return await stillSealed(target, { id, from: marker.from }, files);
  } catch {
    return false; // what cannot be checked is not proved
  }
}

/** One step of the move, with the lock held and the state read fresh. */
async function moveLocked(legacy: string, target: string, files: MoveFiles): Promise<SettledHome> {
  const parent = dirname(target);
  // The lock is exclusive and the system frees it when a mover stops, so any staging folder here
  // belongs to a mover that is gone.
  for (const name of await readdir(parent).catch(() => [] as string[])) {
    if (name.startsWith(`${basename(target)}.incoming-`)) await files.rm(join(parent, name), { recursive: true, force: true });
  }
  const kept = (other: string): SettledHome => ({ home: legacy, conflict: { kept: legacy, other } });
  // An empty earlier folder (recreated after a move finished, say) holds no identity.
  const hasLegacy = await earlierFiles(legacy);
  if (hasLegacy && await notAFolder(target)) return kept(target);
  const hasTarget = await occupied(target);
  const custodies = await custodyFolders(legacy, files);
  if (custodies.length > 1) {
    throw mustFix(`More than one folder beside ${legacy} is named ${basename(legacy)}${CUSTODY}...: DataConnect cannot tell which one holds the earlier remote access files (${custodies.join(", ")}). Keep only the one you want, then start DataConnect again. Nothing was removed.`);
  }
  const found = custodies[0];
  if (found !== undefined && hasTarget) {
    // A move stopped after it published, before the home was recorded. The folder at the new home is adopted only
    // when what the marker recorded at publish time proves it is that copy; otherwise both are left as they are.
    const marker = await readMarker(target, files);
    if (custodyNamed(marker, legacy) === found && (await publishedIsOurs(found, target, marker, files))) return { home: target };
    throw unprovable(found, target, legacy);
  }
  if (found !== undefined && hasLegacy) return kept(found); // the earlier path was made again meanwhile: two identities, neither removed
  if (found === undefined && !hasLegacy) return { home: target }; // nothing to move: any note left at the new home goes once the home is recorded
  if (found === undefined && hasTarget) return kept(target); // files at the new home that no move of ours published: another identity
  // A move that stopped before it published resumes from the folder it put in custody (`found`): nothing is renamed back.
  const source = found ?? legacy;
  const rootMode = (await lstat(source)).mode & 0o7777;
  // Look again just before publishing, still under the lock. Rename replaces an empty folder, which
  // is fine, and refuses one with files in it, which is an error; this check turns the second case
  // into the same kept-original conflict as a folder found at the start.
  const stillFree = async () => !(await notAFolder(target)) && !(await occupied(target));
  // Windows will not rename onto an existing folder, even an empty one, so clear an empty one first.
  // `rmdir` refuses a folder with anything in it, so this can never remove files.
  const clearEmpty = () => rmdir(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const taken = () => (found === undefined ? kept(target) : Promise.reject(unprovable(found, target, legacy)));
  try {
    if (!(await stillFree())) return await taken();
    await clearEmpty();
    await renameRetrying(source, target, files);
    return { home: target };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  // Across disks: take custody of the earlier folder, copy from it, and let cleanup remove that folder and nothing else.
  if (!(await lstat(source)).isDirectory()) {
    throw mustFix(`The earlier remote access folder ${legacy} is a link or not a folder, so DataConnect will not move it. Make it a real folder, or set ${REACHABILITY_HOME_ENV} to a folder you choose, then start DataConnect again.`);
  }
  let custody = found;
  if (custody === undefined) {
    custody = `${legacy}${CUSTODY}${randomBytes(4).toString("hex")}`;
    try { await renameRetrying(legacy, custody, files); } catch (error) {
      throw mustFix(`DataConnect could not set the earlier remote access folder (${legacy}) aside to move it (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}). Nothing was changed. Fix the folder's permissions, or set ${REACHABILITY_HOME_ENV} to a folder you choose, then start DataConnect again.`);
    }
  }
  // From here a failure leaves the earlier folder in custody, whole: the next start resumes from it.
  const stage = `${target}.incoming-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    const custodyId = identityOf(await files.lstat(custody, { bigint: true })); // the folder just renamed: what cleanup must still find
    const original = await treeDigest(custody);
    if (original === null) throw new Error("The earlier remote access folder went away during the move");
    // Sockets are not copied (see `special`); the digest check below skips them on both sides.
    const filter = async (source: string) => !special(await lstat(source));
    await files.cp(custody, stage, { filter });
    if ((await treeDigest(stage)) !== original) throw new Error("The copy of the remote access files differs from the original");
    // A rename in the same folder keeps the folder's identity: this is what must be at `target` afterwards, with these files.
    const staged = await folderId(stage);
    if (staged === null) throw new Error("The copy of the remote access files is not a folder");
    const marker = { from: legacy, custody, custodyId, published: { id: staged, digest: original }, mode: rootMode } satisfies Marker;
    await files.writeFile(join(stage, MARKER), JSON.stringify(marker), { mode: 0o600 });
    if (!(await stillFree())) {
      throw unprovable(custody, target, legacy); // the earlier folder is in custody now: there is no earlier path to keep using
    }
    // The copied files and folders were synced as they were written; the marker and the folder holding it are not.
    await syncPath(join(stage, MARKER), false);
    await syncPath(stage, true);
    await clearEmpty();
    await files.rename(stage, target);
    await syncPath(dirname(target), true); // the new name itself, before the original goes
    if ((await treeDigest(target)) !== original) throw new Error("The published remote access files differ from the original");
    // Replaced since the rename: not the copy that was checked. Both are left as they are.
    if (!(await stillSealed(target, { id: staged, from: legacy }, files))) throw unprovable(custody, target, legacy);
  } catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined); // the stage only: once published it is gone
    throw error;
  }
  // The new home is published and checked. The earlier folder in custody is removed only after the home is recorded.
  return { home: target };
}

/** Something that failed in cleanup, as what is left over: the path, the cause, and which home is in use. */
function leftoverOf(path: string, error: unknown, target: string, note: string, also = ""): Leftover {
  const { code, path: at } = error as { code?: string; path?: string };
  const where = at === undefined || at === path ? "" : ` at ${at}`;
  return { path, why: `${code ?? (error as Error).message}${where}${also}. DataConnect uses ${target}; ${note}. This is tried again at every start` };
}
const EARLIER_NOTE = "this earlier folder is not used: delete it when you can";
/** The earlier path itself, when cleanup failed before it could look: the owner's chosen way may be in it. */
const UNCHECKED_NOTE = "leave this folder as it is";

/**
 * The cleanup once the copy is published, with the new home already the one in use. It removes the custody
 * folder the marker names (a sibling with a custody name that is a real folder), then the marker, then gives
 * the new home the earlier folder's mode (the marker holds it). It never removes the earlier path: a
 * folder there now was not made by a move of ours, and is reported. Each step is best-effort: the first failure
 * is returned with what blocked it, and the marker stays while the custody folder does.
 */
async function cleanUpAfterPublish(legacy: string, target: string, files: MoveFiles): Promise<Leftover | null> {
  const marker = await readMarker(target, files);
  const custody = custodyNamed(marker, legacy);
  const rootMode = typeof marker?.mode === "number" && Number.isInteger(marker.mode) && marker.mode >= 0 && marker.mode <= 0o7777 ? marker.mode : null;
  let custodyLeft: Leftover | null = null;
  if (custody !== null) custodyLeft = await removeCustody(custody, marker?.custodyId, target, files);
  const markerLeft = custodyLeft !== null || !(await present(join(target, MARKER))) ? null : await removeMarker(target, files);
  const modeLeft = custodyLeft !== null || markerLeft !== null || rootMode === null ? null : await applyRootMode(target, rootMode, files);
  const strayLeft = (await earlierFiles(legacy))
    ? { path: legacy, why: (await present(join(legacy, CHOSEN_WAY_FILE)))
      ? `files that this install did not move are here. DataConnect uses ${target}, and only ${CHOSEN_WAY_FILE} here: keep that file, it holds your choice of remote access. Check the others, then delete them when you can. This is checked at every start`
      : `an earlier folder that this install did not move is here. DataConnect uses ${target}; this folder is not used and was not removed: check it, then delete it when you can. This is checked at every start` }
    : null;
  return custodyLeft ?? markerLeft ?? modeLeft ?? strayLeft;
}

async function removeMarker(target: string, files: MoveFiles): Promise<Leftover | null> {
  const marker = join(target, MARKER);
  try { await files.rm(marker, { force: true }); return null; } catch (error) {
    return leftoverOf(marker, error, target, "this note that the move finished is harmless: delete it when you can");
  }
}

/** The earlier folder's own mode goes last: the marker needed a folder that could be written to. The app keeps writing in its home, so its owner always keeps full access. */
async function applyRootMode(target: string, rootMode: number, files: MoveFiles): Promise<Leftover | null> {
  try { await files.chmod(target, rootMode | 0o700); return null; } catch (error) {
    return leftoverOf(target, error, target, "its folder mode could not be set to the earlier folder's");
  }
}

/**
 * Remove a custody folder, whose copy is published and whose home is recorded. Best-effort: a failure is returned,
 * never thrown, with the path that blocked it. What it removes is the folder this install renamed: before every
 * chmod and every removal the path is looked at again and must still be a real folder with the device and inode the
 * marker recorded right after the rename (the same parent is part of the name check). A folder that is not, or a
 * marker that recorded none, stops it and is reported, never removed. Links inside the folder are removed as links,
 * never followed. A folder that cannot be written to cannot have its entries removed, so its root is made writable
 * only when the first removal has failed on it, for the one retry, and put back if that fails too (a mode that
 * cannot be put back is said too). Nothing outside the custody folder is ever changed. Node has no recursive delete
 * relative to an open folder, so a window between the last look and the removal remains: closing it takes someone
 * with write access to the account's own folders.
 */
async function removeCustody(custody: string, custodyId: unknown, target: string, files: MoveFiles): Promise<Leftover | null> {
  const stop = (why: string): Leftover => ({ path: custody, why: `${why}. DataConnect uses ${target}; it was not removed: check it, then delete it when you can. This is checked at every start` });
  if (typeof custodyId !== "string") return stop("the marker does not say which folder this install put aside");
  /** The custody folder as it is now: "gone", a reason it is not the folder that was put aside, or its details. */
  const look = async (): Promise<"gone" | string | { mode: number }> => {
    const info = await files.lstat(custody, { bigint: true }).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : error));
    if (info === null) return "gone";
    if (info instanceof Error) return `it could not be inspected (${(info as NodeJS.ErrnoException).code ?? info.message})`;
    if (!info.isDirectory()) return "this is not a folder";
    if (identityOf(info) !== custodyId) return "this is not the folder this install put aside: another folder has its name";
    return { mode: Number(info.mode) & 0o7777 };
  };
  const first = await look();
  if (first === "gone") return null;
  if (typeof first === "string") return stop(first);
  const attempt = () => files.rm(custody, { recursive: true, force: true });
  try { await attempt(); return null; } catch (failed) {
    const code = (failed as NodeJS.ErrnoException).code;
    const now = code === "EACCES" || code === "EPERM" ? await look() : null;
    if (now === "gone") return null;
    if (typeof now === "string") return stop(now);
    if (now === null || (now.mode & 0o200) !== 0) return leftoverOf(custody, failed, target, EARLIER_NOTE);
    await files.chmod(custody, now.mode | 0o700).catch(() => undefined);
    const again = await look();
    if (again === "gone") return null;
    if (typeof again === "string") return stop(again);
    try { await attempt(); return null; } catch (second) {
      const back = await look();
      const restore = typeof back === "string" ? "" : await files.chmod(custody, now.mode).then(() => "", (error: NodeJS.ErrnoException) => `; its mode ${now.mode.toString(8)} could not be put back (${error.code ?? error.message})`);
      return leftoverOf(custody, second, target, EARLIER_NOTE, restore);
    }
  }
}

/**
 * The home is recorded: it is the only home, and nothing an earlier move left is a choice. Cleanup removes the
 * custody folder the marker names and reports anything else at the earlier path, never touching it. The lock is
 * tried once, never waited for, so a held lock never delays a start. A failure, including not getting the lock,
 * is reported and never stops the home from being used.
 */
async function tidyAfterRecord(legacy: string, target: string, files: MoveFiles): Promise<Leftover | null> {
  try {
    return await withMoveLock(target, () => cleanUpAfterPublish(legacy, target, files), 0);
  } catch (error) {
    const busy = /^Another DataConnect process/.test((error as Error).message);
    return leftoverOf(legacy, error, target, busy ? "cleanup was not tried: it runs at the next start" : UNCHECKED_NOTE);
  }
}

/**
 * Copy a folder tree for a move across disks, each file written to disk before it is closed and then given
 * the source's mode. The sync goes through the handle that wrote the file, so the destination is opened once
 * and never again: a second open needs write access on Windows and would fail on a read-only file. The mode
 * comes after the sync for the same reason. A folder is synced once its entries are in it; a system that will
 * not open a folder to sync it (Windows) is skipped. A file that fails to sync stops the move, with the
 * original still whole. Links are copied as links; `filter` leaves out what is not a file, folder or link.
 * The mode of the root folder itself is not applied here (see `moveLocked`).
 */
export async function copyTreeSynced(from: string, to: string, options: { filter: (source: string) => Promise<boolean>; open?: typeof open }): Promise<void> {
  await copyEntry(from, to, options, true);
}

async function copyEntry(from: string, to: string, options: { filter: (source: string) => Promise<boolean>; open?: typeof open }, root: boolean): Promise<void> {
  if (!(await options.filter(from))) return;
  const openFile = options.open ?? open;
  const info = await lstat(from);
  if (info.isSymbolicLink()) {
    await symlink(await readlink(from), to);
  } else if (info.isDirectory()) {
    await mkdir(to, { mode: 0o700 });
    for (const name of await readdir(from)) await copyEntry(join(from, name), join(to, name), options, false);
    await syncPath(to, true);
    // The root stays 0700 for the caller: it still writes the marker into it, and cleans it up on an error.
    if (!root) await chmod(to, info.mode & 0o7777);
  } else {
    const written = await openFile(to, "wx", 0o600);
    try {
      const source = await openFile(from, "r");
      try {
        const buffer = Buffer.allocUnsafe(1 << 20);
        for (let read = await source.read(buffer, 0, buffer.length, null); read.bytesRead > 0; read = await source.read(buffer, 0, buffer.length, null)) {
          // A write may take fewer bytes than it was given: write the rest, and fail when nothing is written.
          for (let done = 0; done < read.bytesRead;) {
            const { bytesWritten } = await written.write(buffer, done, read.bytesRead - done);
            if (bytesWritten <= 0) throw new Error(`The copy of ${from} made no progress at byte ${done}`);
            done += bytesWritten;
          }
        }
      } finally { await source.close(); }
      await written.sync();
    } finally { await written.close(); }
    await chmod(to, info.mode & 0o7777);
  }
}

/** Sync a folder (skipped when the system will not open it) or a file of ours that is writable. */
async function syncPath(path: string, folder: boolean): Promise<void> {
  let handle;
  try { handle = await open(path, folder ? "r" : "r+"); } catch (error) {
    if (folder) return; // some systems cannot open a folder
    throw error;
  }
  try { await handle.sync(); } catch (error) {
    if (!folder) throw error;
  } finally { await handle.close(); }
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

/**
 * What a reset does about the home the data folder's record names. It removes that home only when the
 * home's mark holds the record's id: a record can be wrong or edited, and a recursive remove must never
 * follow it to a folder the app did not make. `kept`: left in place, named, and the reset ends as not
 * finished. `blocked`: the record or the home could not be inspected, so nothing is removed at all (the
 * record is the only pointer, and the data folder that holds it would go).
 */
type RecordedHome =
  | { verdict: "none" }
  | { verdict: "ours"; home: string; id: string; identity: string }
  | { verdict: "absent"; home: string }
  | { verdict: "kept"; home: string; why: string }
  | { verdict: "blocked"; why: string };

async function recordedHomeFor(dataDir: string, where: HomeWhere): Promise<RecordedHome> {
  const record = await loadRecord(dataDir);
  if (record === null || record === "corrupt") return { verdict: "none" }; // names nothing
  if (record === "unreadable") return { verdict: "blocked", why: `${recordPath(dataDir)} could not be read, so a reset cannot tell which folder it names` };
  const reckless = await recklessHome(record.home, dataDir, where);
  if (reckless !== null) return { verdict: "kept", home: record.home, why: `is named by this install's record (${recordPath(dataDir)}) but ${reckless}: it is not removed` };
  const owner = await ownership(record.home, record.id, where);
  if (owner === "uninspectable") return { verdict: "blocked", why: `${record.home} (named by ${recordPath(dataDir)}) could not be inspected, so nothing was removed` };
  if (owner === "not-ours") return { verdict: "kept", home: record.home, why: `is named by this install's record (${recordPath(dataDir)}) but is not marked as this install's: it is not removed` };
  if (owner === "absent") return { verdict: "absent", home: record.home };
  // The folder's own identity (device and inode) goes with the record's id: a reset that waited for its
  // locks removes this folder only if it is still this one (see `wipeUnderMoveLocks`).
  try {
    const identity = identityOf(await filesOf(where).lstat(record.home, { bigint: true }));
    return { verdict: "ours", home: record.home, id: record.id, identity };
  } catch { return { verdict: "blocked", why: `${record.home} (named by ${recordPath(dataDir)}) has no identity this system can check, so nothing was removed` }; }
}

/** What a reset read about the record, as one string: compared again after the locks are held. */
const recordedSignature = (recorded: RecordedHome) => JSON.stringify(recorded);

/** The homes this install may use, where a mover may hold a lock: the ones to lock before a reset. */
async function homesToLock(dataDir: string, where: HomeWhere, recorded: RecordedHome): Promise<string[]> {
  const { state, dot } = await homeCandidates(dataDir, where);
  return [...new Set([dot, ...((where.platform ?? process.platform) === "linux" ? [state] : []), ...(recorded.verdict === "ours" ? [recorded.home] : [])])].sort();
}

/** Every place an install's remote access home may be, on any system: the ones a reset removes. */
async function homesToRemove(dataDir: string, where: HomeWhere, recorded: RecordedHome): Promise<string[]> {
  const { state, dot } = await homeCandidates(dataDir, where);
  return [...new Set([dot, state, ...(recorded.verdict === "ours" ? [recorded.home] : [])])].sort();
}

// --- The hand-set home --------------------------------------------------------------------------
//
// A home an owner chose with `PDPP_REACHABILITY_HOME` may be a folder the app did not create, and the
// app's own entry names are generic (`setup`, `identities`), so a reset never removes anything inside
// it, nor the link to it. Whether a folder to wipe is that home, inside it, or holds it, is decided by
// file identity (`Identify`), never by comparing spellings: on a case-insensitive volume (the macOS
// default) one folder has many spellings. Any check that fails leaves the folder in place (fail closed).

class Unchecked extends Error {}

type HomeKeep = {
  /** The folder the configured path leads to. */
  homeId: string;
  /** The configured path itself when it is a link: the link is kept as well as what it leads to. */
  linkId: string | null;
  /** Every folder above the home, by the configured path and by its real path. */
  above: Set<string>;
  /** Changes when the home is replaced: compared again before each remove. */
  signature: string;
};

const parentsOf = (path: string): string[] => {
  const found: string[] = [];
  for (let up = dirname(path); up !== path && !found.includes(up); path = up, up = dirname(path)) found.push(up);
  return found;
};

const linkIdentity = async (path: string): Promise<string | null> => {
  const info = await lstat(path, { bigint: true }).catch(() => null);
  if (!info?.isSymbolicLink()) return null;
  try { return identityOf(info); } catch { throw new Unchecked(`could not check ${path}`); }
};

/** Identity of every folder above `path`, by its spelling and by where it really is. A failed check throws `Unchecked`. */
async function aboveIds(path: string, identify: Identify): Promise<Set<string>> {
  const real = await realpath(dirname(path)).then((parent) => join(parent, basename(path)), () => path);
  const ids = new Set<string>();
  for (const folder of new Set([...parentsOf(path), ...parentsOf(real)])) {
    try { ids.add((await identify(folder)).id); } catch { throw new Unchecked(`could not check ${folder}`); }
  }
  return ids;
}

/** What is wrong with a hand-set home; a reset and a start both say it this way. */
const homeSettingProblem = (chosen: string, why: string) => `${REACHABILITY_HOME_ENV} is set (${chosen}) but ${why}`;

const chosenPath = (where: HomeWhere) => (where.env ?? process.env)[REACHABILITY_HOME_ENV]?.trim() || null;

async function keepOf(where: HomeWhere): Promise<HomeKeep | null> {
  const chosen = chosenPath(where);
  if (chosen === null) return null;
  // Startup uses a set override verbatim, so a reset that cannot turn it into an existing absolute folder
  // does not know what to spare: it removes nothing, and says which setting blocked it.
  const blocked = (why: string) => new Unchecked(`${homeSettingProblem(chosen, why)}, so nothing was removed. Fix or unset it, then run the reset again`);
  if (!isAbsolute(chosen)) throw blocked("is not an absolute path");
  const identify = where.identify ?? fileIdentity;
  // One followed lookup gives both the identity and whether it is a folder. A file, or a link to one, is no
  // folder: startup would use it verbatim and fail, so the reset cannot know what to spare.
  let looked: { id: string; isFolder: boolean };
  try { looked = await identify(chosen); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw blocked(code === "ENOENT" || code === "ENOTDIR" ? "is not an existing folder" : "could not be checked");
  }
  if (!looked.isFolder) throw blocked("is not a folder");
  const homeId = looked.id;
  const linkId = await linkIdentity(chosen);
  const real = await realpath(chosen).catch(() => null);
  const above = await aboveIds(chosen, identify);
  if (real !== null) for (const id of await aboveIds(real, identify)) above.add(id);
  return { homeId, linkId, above, signature: JSON.stringify([homeId, linkId, real]) };
}

type Fate = "keep" | "descend" | "remove";

/** What a reset does with a folder or file `path`: leave it (it is the home, the link to it, or inside it), go through what is in it (it holds the home), or remove it. */
async function fateOf(path: string, keep: HomeKeep | null, identify: Identify): Promise<Fate> {
  if (keep === null) return "remove";
  const ids = await aboveIds(path, identify);
  if (ids.has(keep.homeId)) return "keep";
  const info = await lstat(path, { bigint: true });
  if (info.isSymbolicLink()) { // a link is removed as a link, never followed
    try { return keep.linkId === identityOf(info) ? "keep" : "remove"; } catch { throw new Unchecked(`could not check ${path}`); }
  }
  let id: string;
  try { id = (await identify(path)).id; } catch { throw new Unchecked(`could not check ${path}`); }
  if (id === keep.homeId) return "keep";
  return info.isDirectory() && keep.above.has(id) ? "descend" : "remove";
}

/**
 * Remove `path` except the hand-set home, anything inside it and the link to it. A folder that holds the
 * home is gone through, and what leads to the home stays. Right before each remove the home is looked up
 * again: if the answer changed, nothing more is removed. What could not be checked is recorded in `skipped`.
 */
async function removeAround(path: string, keep: HomeKeep | null, where: HomeWhere, remove: (path: string) => Promise<void>, skip: (path: string, why: string) => void): Promise<void> {
  const identify = where.identify ?? fileIdentity;
  try {
    const fate = await fateOf(path, keep, identify).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "keep" as const; // gone already
      throw error instanceof Unchecked ? error : new Unchecked(`could not check ${path}`);
    });
    if (fate === "keep") return;
    if (fate === "descend") {
      for (const name of await readdir(path)) await removeAround(join(path, name), keep, where, remove, skip);
      return;
    }
    if (keep !== null && (await keepOf(where))?.signature !== keep.signature) throw new Unchecked(`the folder you chose changed while ${path} was being checked`);
    await remove(path);
  } catch (error) {
    if (!(error instanceof Unchecked)) throw error;
    skip(path, error.message);
  }
}

/**
 * Remove a tree, going through every entry even when one cannot be removed, then throw the first failure.
 * With `rm(recursive)` a failure can be reported before sibling entries are removed, so whether the rest
 * of the tree was removed depended on entry order and timing, not on what could be removed. Like
 * `rm(force)`, an entry that is already gone is not a failure, and a folder that cannot be listed is still
 * removed when it is empty. A symlink is removed, never followed; a folder is checked to be the same real
 * folder (device and inode) just before it is listed, so one swapped for a link is refused, not emptied.
 * Node has no handle-relative listing, so a swap after that check, while the folder is listed and emptied, is not
 * caught; the old `rm(recursive)` had the same limit.
 */
async function removeTree(path: string): Promise<void> {
  const info = await lstatOrGone(path);
  if (info === null) return;
  if (!info.isDirectory()) {
    await rm(path, { force: true });
    return;
  }
  const again = await lstatOrGone(path);
  if (again === null) return;
  if (!again.isDirectory() || again.dev !== info.dev || again.ino !== info.ino) {
    throw new Error(`${path} changed while it was being removed; it was left in place`);
  }
  let failure: unknown = null;
  let names: string[] = [];
  try {
    names = await readdir(path);
  } catch (error) {
    if (isGone(error)) return;
    failure = error; // An unlistable folder may still be empty: rmdir below decides.
  }
  for (const name of names) {
    try {
      await removeTree(join(path, name));
    } catch (error) {
      failure ??= error;
    }
  }
  try {
    await rmdir(path);
  } catch (error) {
    if (isGone(error)) return;
    throw failure ?? error;
  }
}

const isGone = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
const lstatOrGone = (path: string) => lstat(path).catch((error: unknown) => {
  if (isGone(error)) return null;
  throw error;
});

/** The reset leaves a whole root it was asked to remove: it is the hand-set home or lies inside it. A root that cannot be checked is not "kept" here; the wipe leaves it and says so. */
async function keptAsHome(root: string, keep: HomeKeep | null, identify: Identify, where: HomeWhere): Promise<boolean> {
  if (keep === null || await lstatMaybe(root, where) === null) return false;
  return (await fateOf(root, keep, identify).catch(() => null)) === "keep";
}

/** `lstat`, where only "not there" means absent: any other failure is a path that could not be inspected. */
async function lstatMaybe(path: string, where: HomeWhere) {
  try { return await filesOf(where).lstat(path); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new Unchecked(`could not inspect ${path} (${code ?? "error"}): nothing was removed`);
  }
}

/** A home and its half-finished copies (`<home>.incoming-*`): real folders only, never a link or a file. */
async function homeFolders(home: string, where: HomeWhere): Promise<string[]> {
  const parent = dirname(home);
  const siblings = await filesOf(where).readdir(parent).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [] as string[];
    throw new Unchecked(`could not inspect ${parent} (${error.code ?? "error"}): nothing was removed`);
  });
  const names = [basename(home), ...siblings.filter((name) => name.startsWith(`${basename(home)}.incoming-`))];
  const found: string[] = [];
  for (const name of names) {
    const path = join(parent, name);
    if ((await lstatMaybe(path, where))?.isDirectory()) found.push(path);
  }
  return found;
}

/** `blocked`: the folder set by hand cannot be used, so a reset must stop before it does anything. */
export type ResetPlan = { remove: string[]; notes: string[]; blocked?: true; kept: string[] };

/**
 * What a reset would remove of remote access files, for its preview, and what it leaves and why. Reads
 * only; takes no lock. The hand-set home (if any) is never removed, nor is anything inside it.
 */
export async function remoteAccessPlan(dataDir: string, where: HomeWhere = {}, roots: string[] = []): Promise<ResetPlan> {
  const identify = where.identify ?? fileIdentity;
  const notes: string[] = [];
  let keep: HomeKeep | null;
  let folders: string[];
  const recorded = await recordedHomeFor(dataDir, where);
  try {
    keep = await keepOf(where);
    if (recorded.verdict === "blocked") throw new Unchecked(`${recorded.why}.`);
    folders = (await Promise.all((await homesToRemove(dataDir, where, recorded)).map((home) => homeFolders(home, where)))).flat();
  } catch (error) {
    if (!(error instanceof Unchecked)) throw error;
    return { remove: [], notes: [error.message], blocked: true, kept: [] };
  }
  if (recorded.verdict === "kept") notes.push(`${recorded.home} ${recorded.why}.`);
  const remove: string[] = [];
  for (const path of folders) {
    const fate = await fateOf(path, keep, identify).catch(() => null);
    if (fate === null) notes.push(`${path} could not be checked against the folder set by hand: not removed.`);
    else if (fate !== "keep") remove.push(path);
  }
  if (keep !== null) notes.push(`${(where.env ?? process.env)[REACHABILITY_HOME_ENV]?.trim()} was set by hand (${REACHABILITY_HOME_ENV}): left alone, nothing inside it is removed, even where it sits inside a folder this reset removes. To clear it, delete it yourself.`);
  const kept: string[] = [];
  try {
    for (const root of roots) if (await keptAsHome(root, keep, identify, where)) kept.push(root);
  } catch (error) {
    if (!(error instanceof Unchecked)) throw error;
    return { remove: [], notes: [error.message], blocked: true, kept: [] };
  }
  return { remove, notes, kept };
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
    // The record is read once. Its home, and that folder's identity, are bound to the set of locks taken
    // here; the removal list is built from this read, never from a later one.
    const recorded = await recordedHomeFor(dataDir, where);
    return await holding(await homesToLock(dataDir, where, recorded), async () => {
      const remove = async (path: string) => {
        attempting = path;
        await removeTree(path);
        attempting = null;
        removed.push(path);
      };
      const skip = (path: string, why: string) => { where.skipped?.push(`${path}: ${why}`); };
      // If the hand-set home, or a folder this reset must look at, cannot be inspected, nothing can be known
      // to be safe: remove nothing (the data folder holds the record that names the home).
      let keep: HomeKeep | null;
      let roots: string[];
      try {
        keep = await keepOf(where);
        if (recorded.verdict === "blocked") throw new Unchecked(`${recorded.why}.`);
        roots = [...(await Promise.all((await homesToRemove(dataDir, where, recorded)).map((home) => homeFolders(home, where)))).flat(), ...paths];
      } catch (error) {
        if (!(error instanceof Unchecked)) throw error;
        where.skipped?.push(error.message);
        return removed;
      }
      // The locks were waited for: if the record or the folder it names is not what the locks were taken for,
      // a home may be unlocked. Remove nothing.
      if (recordedSignature(await recordedHomeFor(dataDir, where)) !== recordedSignature(recorded)) {
        where.skipped?.push("the record of where remote access keeps its files, or the folder it names, changed while the reset waited for its locks: nothing was removed. Run the reset again");
        return removed;
      }
      if (recorded.verdict === "kept") skip(recorded.home, recorded.why);
      const identify = where.identify ?? fileIdentity;
      for (const path of roots) {
        try {
          if (await lstatMaybe(path, where) === null) continue;
          // A root the hand-set home covers is not removed, and the reset must not finish as if it had been.
          if (paths.includes(path) && await keptAsHome(path, keep, identify, where)) skip(path, `lies inside the folder set by hand (${REACHABILITY_HOME_ENV}), which a reset never removes`);
          else await removeAround(path, keep, where, remove, skip);
        } catch (error) {
          if (!(error instanceof Unchecked)) throw error;
          skip(path, error.message);
        }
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
 * - Otherwise the home recorded in the data folder (`HOME_RECORD`). A recorded home that is gone or
 *   unusable refuses the start with what to do. With nothing recorded, an identity saved at either
 *   place `remoteHome` offers is used, else `remoteHome`; the home is made and recorded.
 *
 * The caller checks the result with `socketHomeFit`; a home that is still too long is a real limit.
 */
export async function settleDesktopGozarHome(dataDirGiven: string, where: HomeWhere = {}): Promise<SettledHome> {
  const chosen = chosenPath(where);
  if (chosen !== null) {
    // Used verbatim, so a relative path would depend on the working folder: refuse it, as a reset does.
    if (!isAbsolute(chosen)) throw mustFix(`${homeSettingProblem(chosen, "is not an absolute path")}. Fix or unset it, then start DataConnect again`);
    return { home: chosen };
  }
  const dataDir = resolve(dataDirGiven);
  const platform = where.platform ?? process.platform;
  const legacy = join(dataDir, "reachability");
  const files = filesOf(where);
  const waitMs = where.lockWaitMs ?? 30_000;
  const hasLegacy = await earlierFiles(legacy);
  // The record is read first: only when nothing is recorded may an earlier folder that fits be used as it is.
  const record = await readRecord(dataDir);
  if (record === null && hasLegacy && socketHomeFit(legacy, platform).fits) return { home: legacy };
  const startOver = `delete ${recordPath(dataDir)} to start remote access again with a new identity (the old one cannot be recovered), then start DataConnect again`;
  let target: string;
  if (record !== null) {
    const reckless = await recklessHome(record.home, dataDir, where);
    if (reckless !== null) throw mustFix(`The file that says where remote access keeps its files (${recordPath(dataDir)}) names ${record.home}, which ${reckless}. Remote access will not use it: ${startOver}.`);
    const owner = await ownership(record.home, record.id, where);
    // The record is made with the home, so a recorded home that is not there was removed by someone.
    if (owner === "absent") throw mustFix(`DataConnect saved this install's remote access files at ${record.home}, but that folder is gone. Put it back, or ${startOver}.`);
    if (owner !== "ours") throw mustFix(`DataConnect saved this install's remote access files at ${record.home}, but that is not the folder it made (${owner === "uninspectable" ? "it cannot be read" : "it is not marked as this install's"}). Put the right folder back, or ${startOver}.`);
    target = record.home;
  } else {
    const found = await whereIdentityIs(dataDir, where, hasLegacy);
    if ("home" in found) return found;
    target = found.target;
  }
  // The record names the home: from here it is the only home, and an earlier folder is cleanup, not a choice.
  if (record !== null) {
    const leftover = hasLegacy || await present(join(target, MARKER)) ? await tidyAfterRecord(legacy, target, files) : null;
    return leftover === null ? { home: target } : { home: target, leftover };
  }
  // Nothing recorded yet: the copies are compared as the move needs. A leftover marker (no earlier folder) means a
  // move stopped after removing it; clear it under the lock.
  const settled: SettledHome = hasLegacy || await present(join(target, MARKER)) || (await custodyFolders(legacy, files)).length > 0 ? await moveState(legacy, target, files, waitMs) : { home: target };
  if (settled.conflict !== undefined || settled.home !== target) return settled;
  // Nothing recorded yet: make the home, mark it as this install's, and record it. If that cannot be saved,
  // a later change of the state folder setting could start a second identity, so remote access stays off
  // (the caller refuses it with this message) until it can be.
  const reckless = await recklessHome(target, dataDir, where);
  if (reckless !== null) throw mustFix(`DataConnect would keep remote access files at ${target}, which ${reckless}. Set ${REACHABILITY_HOME_ENV} to a folder you choose, then start DataConnect again.`);
  type Saving = { won: true; leftover: Leftover | null } | { won: false; winner: Recorded; ownFiles: boolean };
  let saved: Saving;
  try {
    // The record is the decision. Under the lock of the home the start chose (so two starts of one home do not
    // mix their marks), create the record exclusively: the start that creates it owns the data folder's home, and
    // any other start, whichever home it chose, uses that one.
    saved = await withMoveLock(target, async (): Promise<Saving> => {
      // Exactly what this attempt made, and nothing else, is what it may take back.
      const made: { created: boolean; folder: string | null; markId: string | null } = { created: false, folder: null, markId: null };
      // The home is recorded, and the lock is still held: now what the move left (the custody folder, a note) goes.
      const recorded = async (): Promise<Saving> => ({ won: true, leftover: await cleanUpAfterPublish(legacy, target, files).catch((error: unknown) => leftoverOf(legacy, error, target, UNCHECKED_NOTE)) });
      const lost = async (winner: Recorded): Promise<Saving> => {
        if (winner.home === target) return recorded(); // the same home: the lock above ordered the two starts
        if ((await placeOf(target, where)) === "files") return { won: false, winner, ownFiles: true };
        if (made.markId !== null && made.folder !== null && (await folderId(target)) === made.folder) { // the folder it was written in, and the mark it wrote
          const mark = await readFile(join(target, OWNER_MARK), "utf8").then((text) => (JSON.parse(text) as { id?: unknown }).id, () => undefined);
          if (mark === made.markId) await rm(join(target, OWNER_MARK), { force: true });
        }
        // Non-recursive: only an empty folder this attempt made, and still the one it made.
        if (made.created && made.folder !== null && (await folderId(target)) === made.folder) await rmdir(target).catch(() => undefined);
        return { won: false, winner, ownFiles: false };
      };
      const winnerOf = async (): Promise<Recorded> => {
        const found = await readRecord(dataDir);
        if (found === null) throw mustFix(`The file that says where remote access keeps its files (${recordPath(dataDir)}) was removed while it was being saved. Start DataConnect again.`);
        return found;
      };
      const now = await readRecord(dataDir);
      if (now !== null) return lost(now); // already saved when this attempt began: it made nothing
      // One non-recursive make (the parent exists: the lock was made beside it). It made the folder only when it
      // succeeds; a folder that was already there, made by anyone else, is not this attempt's to take back.
      try { await files.mkdir(target, { mode: 0o700 }); made.created = true; } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      made.folder = await folderId(target);
      // A mark left by a start that stopped before it recorded the home keeps its id, and is not this attempt's.
      const earlier = await readFile(join(target, OWNER_MARK), "utf8").then((text) => (JSON.parse(text) as { id?: unknown }).id, () => undefined);
      const id = typeof earlier === "string" && earlier !== "" ? earlier : randomUUID();
      // Written in place: a partly written mark reads as "not ours", and the record that makes it matter comes after.
      if (id !== earlier) { await writeFile(join(target, OWNER_MARK), JSON.stringify({ id }), { mode: 0o600 }); made.markId = id; }
      const staged = `${recordPath(dataDir)}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
      try {
        await files.writeFile(staged, JSON.stringify({ version: 1, home: target, id }), { mode: 0o600 });
        try { await files.link(staged, recordPath(dataDir)); } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "EEXIST") return lost(await winnerOf());
          if (code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS" || code === "EXDEV") {
            throw mustFix(`DataConnect needs hard links to save where remote access keeps its files, and the file system of its data folder (${dataDir}) does not support them (${code}). Move the data folder to a file system that does (such as NTFS, APFS or ext4), then start DataConnect again. Remote access stays off until then; the rest of DataConnect works.`);
          }
          throw error;
        }
      } finally { await rm(staged, { force: true }); }
      return recorded();
    }, waitMs);
  } catch (error) {
    if ((error as { code?: unknown }).code === HOME_UNUSABLE) throw error;
    throw mustFix(`DataConnect could not save where remote access keeps its files (${recordPath(dataDir)}): ${(error as Error).message}. Remote access stays off until it can; the rest of DataConnect works. Fix the folder's permissions or free some space, then start DataConnect again.`);
  }
  if (saved.won) return saved.leftover === null ? settled : { home: target, leftover: saved.leftover };
  // Another start saved first, for another home: use that one, never this start's own.
  const { winner } = saved;
  const unusable = await recklessHome(winner.home, dataDir, where);
  if (saved.ownFiles) throw mustFix(`Two DataConnect starts chose different folders for remote access files and this one holds files at ${target}, while ${winner.home} was recorded. Nothing was removed. Close DataConnect, keep only the folder you want, delete ${recordPath(dataDir)} if it is the other one, then start DataConnect again.`);
  if (unusable !== null || (await ownership(winner.home, winner.id, where)) !== "ours") throw mustFix(`Another DataConnect start recorded ${winner.home} as where remote access keeps its files, but that folder cannot be used (${unusable ?? "it is not marked as this install's"}). Start DataConnect again.`);
  return { home: winner.home };
}
