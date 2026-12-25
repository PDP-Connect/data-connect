// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { refuseRealHomeInTests, testProcessMark } from "../server/real-home-guard.ts";
import { spawnCrashChild } from "./helpers/crash-harness.ts";

// Nothing here writes to, or saves through, a path in the real home: a broken guard must not do harm.
// The helper gets a made-up account home, and the child processes only ask for a path.

const REFUSED = /in the real DataConnect folder of the person running it.*Set HOME, or PDPP_DATA_DIR, to a scratch folder/;
const inTest = { NODE_TEST_CONTEXT: "child-v8" };

async function madeUpHome(t: { after: (fn: () => Promise<void>) => void }): Promise<{ accountHome: string; root: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "real-home-guard-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const accountHome = join(root, "account");
  await mkdir(accountHome);
  return { accountHome, root };
}

test("a test is refused every personal folder, also for files and folders that do not exist yet", async (t) => {
  const { accountHome } = await madeUpHome(t);
  for (const path of [".dataconnect/config.json", ".dataconnect", ".pdpp/profiles", ".local/state/dataconnect/remote-1"]) {
    assert.throws(() => refuseRealHomeInTests(join(accountHome, path), { accountHome, env: inTest }), REFUSED, path);
  }
});

test("a link cannot hide the personal folder, whichever side has it", async (t) => {
  const { accountHome, root } = await madeUpHome(t);
  await mkdir(join(accountHome, ".kept-here"));
  await symlink(join(accountHome, ".kept-here"), join(accountHome, ".dataconnect"));
  await symlink(join(accountHome, ".dataconnect"), join(root, "data"));
  await symlink(join(accountHome, ".pdpp"), join(root, "not-there-yet"));
  for (const path of [join(root, "data", "new", "early-features.json"), join(accountHome, ".kept-here", "x"), join(root, "not-there-yet", "profiles")]) {
    assert.throws(() => refuseRealHomeInTests(path, { accountHome, env: inTest }), REFUSED, path);
  }
});

test("a test file started without the test runner is refused too", async (t) => {
  const { accountHome } = await madeUpHome(t);
  const path = join(accountHome, ".dataconnect", "config.json");
  assert.throws(() => refuseRealHomeInTests(path, { accountHome, env: {}, mainScript: "/repo/test/some.test.ts" }), REFUSED);
});

test("a scratch folder is allowed in a test, and everything is allowed outside one", async (t) => {
  const { accountHome, root } = await madeUpHome(t);
  for (const path of [join(root, "scratch", ".dataconnect", "config.json"), join(accountHome, ".dataconnect-other", "x"), join(accountHome, ".tmp", "x")]) {
    assert.equal(refuseRealHomeInTests(path, { accountHome, env: inTest }), path);
  }
  const real = join(accountHome, ".dataconnect", "config.json");
  assert.equal(refuseRealHomeInTests(real, { accountHome, env: {}, mainScript: "/repo/server/index.ts" }), real);
});

test("a child that starts without Node's test marker is still refused", async (t) => {
  const { accountHome } = await madeUpHome(t);
  const path = join(accountHome, ".dataconnect", "config.json");
  assert.throws(() => refuseRealHomeInTests(path, { accountHome, env: testProcessMark(inTest), mainScript: "/repo/child.ts" }), REFUSED);
  assert.deepEqual(testProcessMark({}, "/repo/server/index.ts"), {});

  const child = spawnCrashChild("test/fixtures/print-test-process-mark.ts", { env: { HOME: accountHome } });
  assert.equal((await child.exited).stdout.trim(), "marker: none, part of a test: 1");
});

const server = (file: string) => new URL(`../server/${file}`, import.meta.url).href;
const ASKS = {
  "app settings": `(await import(${JSON.stringify(server("app-config-store.ts"))})).appConfigPath()`,
  "early features": `(await import(${JSON.stringify(server("early-feature-store.ts"))})).earlyFeaturePath()`,
  "browser profiles": `(await import(${JSON.stringify(server("browser-profile-purge.ts"))})).resolveLocalBrowserProfileRoot()`,
  "remote access": `await (await import(${JSON.stringify(server("reachability/socket-home.ts"))})).remoteHome("/data")`,
};

/** Asks a real child process for one path. The runner's own settings are taken out, then `env` is added. */
async function ask(what: keyof typeof ASKS, env: Record<string, string>): Promise<string> {
  const base = { ...process.env };
  for (const name of ["HOME", "NODE_TEST_CONTEXT", "PDPP_TEST_PROCESS", "PDPP_BROWSER_PROFILE_ROOT", "PDPP_DATA_DIR", "XDG_STATE_HOME"]) delete base[name];
  const code = `try { console.log("path " + ${ASKS[what]}) } catch (error) { console.log("refused " + error.message) }`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...base, ...env },
  });
  return stdout.trim();
}

for (const what of Object.keys(ASKS) as (keyof typeof ASKS)[]) {
  test(`the server refuses the real home for ${what} in a test process, and only there`, async (t) => {
    const { root } = await madeUpHome(t);
    assert.match(await ask(what, inTest), /^refused /);
    const scratch = await ask(what, { ...inTest, HOME: root });
    assert.ok(scratch.startsWith(`path ${root}`), scratch);
    assert.match(await ask(what, {}), /^path /);
  });
}

test("a data directory that is a link to the real folder is refused", async (t) => {
  const { root } = await madeUpHome(t);
  const { userInfo } = await import("node:os");
  await symlink(join(userInfo().homedir, ".dataconnect"), join(root, "data"));
  assert.match(await ask("early features", { ...inTest, HOME: root, PDPP_DATA_DIR: join(root, "data") }), /^refused /);
});
