// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Remote access binds two Unix sockets under Gozar's home. A default install must leave room for
// them. This file imports only `socket-home.ts` (Node built-ins), so it runs by itself on the
// macOS, Linux and Windows CI runners: `node --test test/reachability-socket-home.test.ts`.
import assert from "node:assert/strict";
import { mkdir, realpath, rm, rmdir } from "node:fs/promises";
import net from "node:net";
import { homedir } from "node:os";
import { join, sep, win32 } from "node:path";
import test from "node:test";
import { desktopGozarHome, REACHABILITY_HOME_ENV, socketHomeFit, socketHomeLimit } from "../server/reachability/socket-home.ts";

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

test("the old placement, under the data folder, leaves no room on macOS and Windows", () => {
  for (const { platform, home } of accounts.filter(account => account.platform !== "linux")) {
    const dataDir = defaultDataDir[platform](home);
    assert.equal(socketHomeFit(`${dataDir}/reachability`, platform).fits, false, `${platform} ${home}`);
  }
  // The arithmetic behind it: 59 + len(name) bytes of data folder on macOS, against a 60-byte home.
  assert.equal(Buffer.byteLength(defaultDataDir.darwin("/Users/tnunamak")), 59 + "tnunamak".length);
  assert.equal(socketHomeLimit("darwin"), 60);
});

test("the desktop's home fits on every default install and does not depend on the data folder", async () => {
  for (const { platform, home } of accounts) {
    const dataDir = defaultDataDir[platform](home);
    // `existsSync` on a fabricated data folder is false: no earlier-version state to keep.
    const chosen = await desktopGozarHome(dataDir, { userHome: home, exists: () => false });
    assert.equal(socketHomeFit(chosen, platform).fits, true, `${platform} ${home}: ${chosen}`);
    assert.equal(chosen.startsWith(dataDir), false, "the home is outside the data folder");
    // A longer data folder changes nothing about whether it fits.
    const deeper = await desktopGozarHome(`${dataDir}/${"x".repeat(80)}`, { userHome: home, exists: () => false });
    assert.equal(socketHomeFit(deeper, platform).fits, true);
    assert.notEqual(deeper, chosen, "two data folders of one account keep separate homes");
    assert.equal(await desktopGozarHome(dataDir, { userHome: home, exists: () => false }), chosen, "the same data folder gets the same home");
  }
});

test("an owner-chosen home wins, and a home that is still too long is reported by its length", async () => {
  const chosen = await desktopGozarHome("/anywhere", { env: { [REACHABILITY_HOME_ENV]: "/Volumes/short/r" }, userHome: "/Users/x" });
  assert.equal(chosen, "/Volumes/short/r");
  const tooLong = `/Users/${"u".repeat(60)}/.dataconnect/0123abcd`;
  const fit = socketHomeFit(tooLong, "darwin");
  assert.deepEqual({ fits: fit.fits, limit: fit.limit, bytes: fit.bytes }, { fits: false, limit: 60, bytes: Buffer.byteLength(tooLong) });
});

test("state saved under the data folder by an earlier version stays where it is when it fits", async () => {
  const dataDir = join("/home/jo", ".local", "share", "dev.dataconnect", "unified");
  const legacy = join(dataDir, "reachability");
  assert.equal(await desktopGozarHome(dataDir, { userHome: "/home/jo", exists: path => path === legacy }), legacy);
  // The same folder on macOS is far past the limit on any system, so it is not kept.
  const mac = join("/Users/tnunamak", "Library", "Application Support", "dev.dataconnect", "unified");
  const moved = await desktopGozarHome(mac, { userHome: "/Users/tnunamak", exists: () => true });
  assert.equal(moved.startsWith(join("/Users/tnunamak", ".dc-remote") + sep), true);
});

// The kernel decides: on the runner's real account, bind both sockets Gozar makes. The runner's
// default data folder is where an installed app would keep its data. Only CI runs this, because it
// creates folders under the real home. Not on Windows: Node treats a path given to `listen` there
// as a named-pipe name, so no folder path binds at all.
test("both Gozar sockets bind under the desktop's home on this machine's default install", { skip: !process.env.CI || process.platform === "win32" }, async (t) => {
  const platform = process.platform as keyof typeof defaultDataDir;
  const account = await realpath(homedir());
  const dataDir = defaultDataDir[platform](account);
  const home = await desktopGozarHome(dataDir, { userHome: account, exists: () => false });
  const control = join(home, "attached", "att_0123456789abcdef");
  await mkdir(control, { recursive: true });
  // Remove only what this test made. `rmdir` fails on a folder with anything in it, so an
  // install's real state under the same path is never touched.
  t.after(async () => {
    await rm(control, { recursive: true, force: true });
    for (const folder of [join(home, "attached"), home]) await rmdir(folder).catch(() => undefined);
  });
  for (const path of [join(home, "resolver-0123456789ab.sock"), join(control, "control.sock")]) {
    await new Promise<void>((resolve, reject) => {
      const server = net.createServer();
      server.once("error", reject);
      server.listen(path, () => server.close(() => resolve()));
    });
  }
});
