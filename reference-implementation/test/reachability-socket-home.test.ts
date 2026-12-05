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
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import {
  type MoveFiles,
  REACHABILITY_HOME_ENV,
  remoteHome,
  settleDesktopGozarHome as settleWithConflict,
  socketHomeFit,
  socketHomeLimit,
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
    const where = { env: {}, files: noRemoval, platform, userHome: home } as const;
    const chosen = await settleDesktopGozarHome(dataDir, where);
    assert.equal(socketHomeFit(chosen, platform).fits, true, `${platform} ${home}: ${chosen}`);
    assert.equal(chosen.startsWith(dataDir), false, "the home is outside the data folder");
    const deeper = await settleDesktopGozarHome(`${dataDir}/${"x".repeat(80)}`, where);
    assert.equal(socketHomeFit(deeper, platform).fits, true);
    assert.notEqual(deeper, chosen, "two data folders of one account keep separate homes");
    assert.equal(await settleDesktopGozarHome(dataDir, where), chosen, "the same data folder gets the same home");
    assert.match(chosen, /remote-[0-9a-f]{8}$/);
  }
});

test("Linux uses the account's state folder when it leaves room to spare, else the home folder", async () => {
  const dataDir = defaultDataDir.linux("/home/tnunamak");
  const where = { env: {}, platform: "linux", userHome: "/home/tnunamak" } as const;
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
    if (entry.name === ".moved-from.json") continue;
    if (entry.isDirectory()) Object.assign(found, await tree(path, `${prefix}${entry.name}/`));
    else found[`${prefix}${entry.name}`] = await readFile(path, "utf8");
  }
  return found;
}
const exists = (path: string) => stat(path).then(() => true, () => false);
const exdev = Object.assign(new Error("cross-device link"), { code: "EXDEV" });
const identity = { ...saved } as Record<string, string>;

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
    if (from === where.legacy) throw exdev;
    return rename(from, to);
  }) as MoveFiles["rename"] };
  const home = await settleDesktopGozarHome(dataDir, { ...where, files });
  assert.deepEqual(await tree(home), identity);
  assert.equal(await exists(where.legacy), false);
  assert.equal(await exists(join(home, ".moved-from.json")), false);
  assert.equal(await exists(`${home}.incoming`), false);
});

test("a move stopped while copying leaves the earlier folder whole, and the next start finishes it", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  const stopped: Partial<MoveFiles> = {
    rename: (async (from: string, to: string) => {
      if (from === where.legacy) throw exdev;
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
  assert.deepEqual(await tree(where.legacy), identity, "the earlier folder is whole");
  assert.equal(await exists(target), false, "no new identity was started");
  const crossDisk: Partial<MoveFiles> = { rename: stopped.rename! };
  const home = await settleDesktopGozarHome(dataDir, { ...where, files: crossDisk });
  assert.equal(home, target);
  assert.deepEqual(await tree(home), identity, "the partial copy was discarded, not kept");
  assert.equal(await exists(where.legacy), false);
});

test("a move stopped after the new folder was in place removes the old folder on the next start", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  let stopOnce = true;
  const crossDisk = (rm: MoveFiles["rm"]): Partial<MoveFiles> => ({
    rename: (async (from: string, to: string) => {
      if (from === where.legacy) throw exdev;
      return rename(from, to);
    }) as MoveFiles["rename"],
    rm,
  });
  // Stop at the first removal of the old folder, which follows the rename into place.
  await assert.rejects(settleDesktopGozarHome(dataDir, { ...where, files: crossDisk((async (path: string, options?: unknown) => {
    if (path === where.legacy && stopOnce) { stopOnce = false; throw new Error("stopped"); }
    return rm(path, options as never);
  }) as MoveFiles["rm"]) }), /stopped/);
  assert.deepEqual(await tree(target), identity, "the new folder is whole");
  assert.deepEqual(await tree(where.legacy), identity, "the old folder is still there");
  const home = await settleDesktopGozarHome(dataDir, { ...where, files: crossDisk(rm) });
  assert.equal(home, target);
  assert.deepEqual(await tree(home), identity);
  assert.equal(await exists(where.legacy), false, "one identity, not two");
  assert.equal(await exists(join(home, ".moved-from.json")), false);
});

test("a move stopped halfway through removing the old folder finishes on the next start", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  const rename2 = (async (from: string, to: string) => {
    if (from === where.legacy) throw exdev;
    return rename(from, to);
  }) as MoveFiles["rename"];
  await assert.rejects(settleDesktopGozarHome(dataDir, { ...where, files: { rename: rename2, rm: (async (path: string, options?: unknown) => {
    if (path === where.legacy) {
      await rm(join(path, "custody"), { recursive: true, force: true });
      throw new Error("stopped");
    }
    return rm(path, options as never);
  }) as MoveFiles["rm"] } }), /stopped/);
  assert.equal(await exists(join(where.legacy, "custody")), false, "the old folder is partly gone");
  const home = await settleDesktopGozarHome(dataDir, { ...where, files: { rename: rename2 } });
  assert.equal(home, target);
  assert.deepEqual(await tree(home), identity, "the new folder had everything");
  assert.equal(await exists(where.legacy), false);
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

test("two app starts moving at once end with one identity, and the old folder goes only after a complete publish", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  let neverComplete = 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      // At every instant a whole copy of the identity must exist: the old folder, or the new one.
      if (!(await complete(where.legacy)) && !(await complete(target))) neverComplete += 1;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  })();
  const start = () => run(process.execPath, [child, dataDir, where.userHome], { env: { ...process.env, COPY_PAUSE_MS: "300" } });
  const [first, second] = await Promise.all([start(), start()]).finally(async () => {
    sampling = false;
    await sampler;
  });
  for (const out of [first.stdout, second.stdout]) assert.deepEqual(JSON.parse(out), { home: target });
  assert.equal(neverComplete, 0, "a moment with no complete copy of the identity");
  assert.deepEqual(await tree(target), identity);
  assert.equal(await exists(where.legacy), false, "one identity, not two");
  assert.deepEqual((await readdir(join(target, ".."))).sort(), [target.split(/[\\/]/).at(-1)], "no stage, lock or marker left");
  assert.equal(await exists(join(target, ".moved-from.json")), false);
});

test("a lock left by a process that no longer runs is taken over", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  await mkdir(join(target, ".."), { recursive: true });
  const gone = spawn(process.execPath, ["-e", ""]);
  await new Promise((resolve) => gone.once("exit", resolve));
  await writeFile(`${target}.lock`, JSON.stringify({ pid: gone.pid, nonce: "old" }));
  assert.equal(await settleDesktopGozarHome(dataDir, where), target);
  assert.deepEqual(await tree(target), identity);
  assert.equal(await exists(`${target}.lock`), false);
});

test("a lock held by a running process is waited for, then the state is read again", async (t) => {
  const { dataDir, ...where } = await scratch(t);
  const target = await remoteHome(dataDir, where);
  await mkdir(join(target, ".."), { recursive: true });
  await writeFile(`${target}.lock`, JSON.stringify({ pid: process.pid, nonce: "held" }));
  // The holder finishes the move itself, then lets go; this start must adopt that result.
  setTimeout(async () => {
    await rename(where.legacy, target);
    await rm(`${target}.lock`);
  }, 150);
  const started = Date.now();
  assert.equal(await settleDesktopGozarHome(dataDir, where), target);
  assert.equal(Date.now() - started >= 100, true, "it waited");
  assert.deepEqual(await tree(target), identity);
  // A holder that never lets go ends the wait with an error, never with a second move.
  await writeFile(`${target}.lock`, JSON.stringify({ pid: process.pid, nonce: "stuck" }));
  await mkdir(where.legacy, { recursive: true });
  await writeFile(join(where.legacy, "embedding-state.json"), "{}");
  await rm(target, { recursive: true });
  await assert.rejects(settleDesktopGozarHome(dataDir, { ...where, lockWaitMs: 200 }), /Another DataConnect process is moving/);
  assert.equal(await exists(target), false);
  assert.equal(await exists(where.legacy), true);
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
  const home = await settleDesktopGozarHome(dataDir, { env: {}, userHome: account });
  assert.equal(socketHomeFit(home).fits, true, home);
  await assert.doesNotReject(bind(home)());
  // The old placement, where it is over the limit (macOS: always; a short Linux scratch folder may fit).
  const old = join(dataDir, "reachability");
  if (!socketHomeFit(old).fits) await assert.rejects(bind(old)(), "the old placement is too long for a socket");
});
