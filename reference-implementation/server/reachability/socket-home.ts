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
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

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
};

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

/**
 * Put an earlier install's state at `target` without losing or duplicating its identity.
 *
 * The earlier version kept it at `<data folder>/reachability`. Same disk: one atomic rename. Another
 * disk: copy to a hidden sibling, write a marker, rename that into place (atomic), then remove the
 * old folder and the marker. The old folder is never removed before the new one is whole, so a stop at
 * any step leaves one complete copy, and the next start finishes the job:
 * - stopped while copying: the old folder is whole; the partial copy is discarded and redone;
 * - stopped after the rename: the new folder has the marker, so the old folder is removed;
 * - stopped while removing the old folder: the same, since the marker is still there.
 * A new folder without the marker is never overwritten, and the old folder is then left alone.
 */
async function moveState(legacy: string, target: string, files: MoveFiles): Promise<string> {
  const markerPath = join(target, MARKER);
  if (await present(target)) {
    const marker = await files.readFile(markerPath, "utf8").then((text) => JSON.parse(text) as { from?: unknown }, () => null);
    if (marker?.from === legacy) {
      await files.rm(legacy, { recursive: true, force: true });
      await files.rm(markerPath, { force: true });
    }
    return target;
  }
  await files.mkdir(join(target, ".."), { recursive: true, mode: 0o700 });
  try {
    await files.rename(legacy, target);
    return target;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  const incoming = `${target}.incoming`;
  await files.rm(incoming, { recursive: true, force: true });
  await files.cp(legacy, incoming, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
  await files.writeFile(join(incoming, MARKER), JSON.stringify({ from: legacy }), { mode: 0o600 });
  await files.rename(incoming, target);
  await files.rm(legacy, { recursive: true, force: true });
  await files.rm(markerPath, { force: true });
  return target;
}

/**
 * The home to start Gozar with, moving an earlier install's state there first when it must move.
 *
 * - `PDPP_REACHABILITY_HOME`, when set, is the owner's own choice.
 * - State an earlier version saved at `<data folder>/reachability` stays there when that path is
 *   short enough. When it is not, it moves to `remoteHome`, keeping its identity.
 * - Otherwise `remoteHome`.
 *
 * The caller checks the result with `socketHomeFit`; a home that is still too long is a real limit.
 */
export async function settleDesktopGozarHome(dataDir: string, where: HomeWhere = {}): Promise<string> {
  const chosen = (where.env ?? process.env)[REACHABILITY_HOME_ENV]?.trim();
  if (chosen) return chosen;
  const platform = where.platform ?? process.platform;
  const legacy = join(dataDir, "reachability");
  const files = { ...realFiles, ...where.files };
  if (await present(legacy)) {
    if (socketHomeFit(legacy, platform).fits) return legacy;
    return moveState(legacy, await remoteHome(dataDir, where), files);
  }
  const home = await remoteHome(dataDir, where);
  // A move that stopped after removing the old folder leaves only the marker to clean up.
  await files.rm(join(home, MARKER), { force: true });
  return home;
}
