// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Remote access binds two Unix sockets under Gozar's home. A default install must leave room for
// them. This file needs only Node built-ins, so it runs by itself on the macOS, Linux and Windows
// CI runners: `node --test test/reachability-socket-home.test.ts`.
import assert from "node:assert/strict";
import { mkdir, realpath, rm, rmdir } from "node:fs/promises";
import net from "node:net";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import test from "node:test";

// The app data folder the desktop shell hands to the server: Tauri's app data directory for the
// identifier `dev.dataconnect`, plus `unified` (src-tauri/src/unified.rs UNIFIED_DB_DIRECTORY).
const defaultDataDir = {
  darwin: (home: string) => `${home}/Library/Application Support/dev.dataconnect/unified`,
  linux: (home: string) => `${home}/.local/share/dev.dataconnect/unified`,
  win32: (home: string) => win32.join(home, "AppData", "Roaming", "dev.dataconnect", "unified"),
} as const;

// Where the server put Gozar's home before this test was fixed.
const gozarHome = (dataDir: string) => join(dataDir, "reachability");

// The kernel decides: on the runner's real account, bind both sockets Gozar makes
// (`<home>/resolver-<12 hex>.sock` and `<home>/attached/att_<16 hex>/control.sock`).
// Only CI runs this, because it creates folders under the real home.
test("both Gozar sockets bind under the home on this machine's default install", { skip: !process.env.CI }, async (t) => {
  const platform = process.platform as keyof typeof defaultDataDir;
  const account = await realpath(homedir());
  const home = gozarHome(defaultDataDir[platform](account));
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
