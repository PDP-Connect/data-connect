// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Where the desktop keeps Gozar's state home, and how long that path may be.
//
// Gozar binds two Unix sockets under its home and offers no option to put them elsewhere:
// `<home>/resolver-<12 hex>.sock` and `<home>/attached/att_<16 hex>/control.sock`. macOS limits an
// AF_UNIX path to 103 bytes (sun_path is 104 with its NUL); Linux and Windows allow 107. The control
// socket is the longer one, adding 43 bytes, so on macOS the home may be at most 60 bytes. The data
// folder is not short: on macOS it is `/Users/<name>/Library/Application Support/dev.dataconnect/unified`,
// which alone is 59 + len(name) bytes. So the home cannot live under it.
//
// This file imports only Node built-ins, so a test can run it alone on any runner.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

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

export type SocketHomeFit = { folder: string; bytes: number; limit: number; fits: boolean };

export function socketHomeFit(home: string, platform: NodeJS.Platform = process.platform): SocketHomeFit {
  const bytes = Buffer.byteLength(home);
  const limit = socketHomeLimit(platform);
  return { folder: home, bytes, limit, fits: bytes <= limit };
}

/**
 * The home for this data folder: short, per user, and not under the data folder.
 *
 * - `PDPP_REACHABILITY_HOME`, when set, is the owner's own choice.
 * - A `reachability` folder already inside the data folder keeps being used when it is short enough,
 *   so state saved by an earlier version stays where it is.
 * - Otherwise `~/.dc-remote/<8 hex of the data folder>`. The hash keeps two data folders of one
 *   account apart. Gozar's home holds its identity keys and setup, so it must survive a reboot and
 *   cannot go in a runtime or temporary folder.
 *
 * The caller checks the result with `socketHomeFit`; a home that is still too long is a real limit.
 */
export async function desktopGozarHome(dataDir: string, where: {
  env?: NodeJS.ProcessEnv;
  userHome?: string;
  /** Whether a folder already exists; a test replaces it so it never reads the real disk. */
  exists?: (path: string) => boolean;
} = {}): Promise<string> {
  const chosen = (where.env ?? process.env)[REACHABILITY_HOME_ENV]?.trim();
  if (chosen) return chosen;
  const legacy = join(dataDir, "reachability");
  if ((where.exists ?? existsSync)(legacy) && socketHomeFit(legacy).fits) return legacy;
  const userHome = where.userHome ?? homedir();
  const account = await realpath(userHome).catch(() => userHome);
  return join(account, ".dc-remote", createHash("sha256").update(dataDir).digest("hex").slice(0, 8));
}
