// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Runs docker/neko/start-chromium.sh with stand-ins for Chromium and the X
// tools, and reads what the log says when a window cannot be fitted.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const START_SCRIPT = fileURLToPath(new URL("../../docker/neko/start-chromium.sh", import.meta.url));
const SCREEN = 'printf "Width: 1280\\nHeight: 720\\n"';
const PHONE = 'printf "Width: 504\\nHeight: 904\\n"';
const box = (y: number, height: number, width = 1280) =>
  `printf 'Absolute upper-left X: 0\\nAbsolute upper-left Y: ${y}\\nWidth: ${width}\\nHeight: ${height}\\n'`;

/** The log lines about the window after the browser has lived for 15 ticks. */
async function fitLog({ screen = SCREEN, window = box(0, 700), windows = "echo 7", place = "exit 0" }): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), "neko-window-fit-"));
  try {
    const tools = {
      // The stand-in browser lives until the 15th tick ends it.
      launcher: `while [ ! -e "${dir}/stop" ]; do read -r _ < "${dir}/tick" || true; done`,
      sleep: `echo x >> "${dir}/ticks"\nif [ "$(wc -l < "${dir}/ticks")" -ge 15 ]; then : > "${dir}/stop"; echo > "${dir}/tick"; while kill -0 "$(cat "${dir}/pid")" 2>/dev/null; do :; done; fi`,
      xdotool: windows,
      xwininfo: `case "$1" in -root) ${screen} ;; *) ${window} ;; esac`,
      "place-window.py": place,
    };
    for (const [name, body] of Object.entries(tools)) {
      const start = name === "launcher" ? `echo $$ > "${dir}/pid"\n` : "";
      await writeFile(join(dir, name), `#!/bin/sh\n${start}${body}\n`);
      await chmod(join(dir, name), 0o755);
    }
    assert.equal(spawnSync("mkfifo", [join(dir, "tick")]).status, 0);
    const result = spawnSync("/bin/sh", [START_SCRIPT], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`, DISPLAY: ":65000", PDPP_PATCHRIGHT_CHROMIUM_BIN: join(dir, "launcher") },
      timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stderr.split("\n").filter((line) => line.startsWith("start-chromium: ") && line.endsWith("trying again every second"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a window that fits says nothing", async () => {
  assert.deepEqual(await fitLog({ window: box(-41, 761) }), []);
});

test("each reason why a window is not fitted is in the log once", async () => {
  const only = async (options: Parameters<typeof fitLog>[0], words: RegExp) => {
    const lines = await fitLog(options);
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0] ?? "", words);
  };
  await only({ screen: "exit 1" }, /cannot read the screen size/u);
  await only({ window: "exit 1" }, /cannot read the size of a browser window/u);
  await only({}, /still 1280x700 at 0,0 on a 1280x720 screen after 10 tries/u);
  await only({ windows: "exit 1" }, /no browser window found after 10 tries/u);
  // Window 7 does not fit, window 8 does: the log names 7's size.
  const two = `if [ "$2" = 7 ]; then ${box(0, 700)}; else ${box(-41, 761)}; fi`;
  await only({ windows: "echo 7; echo 8", window: two }, /still 1280x700 at 0,0/u);
  // The window comes late, with the wrong size: the log names both reasons.
  const late = await fitLog({ windows: 'if [ "$(wc -l < "${0%/*}/ticks")" -ge 11 ]; then echo 7; fi' });
  assert.equal(late.length, 2, late.join("\n"));
  assert.match(late[0] ?? "", /no browser window found/u);
  assert.match(late[1] ?? "", /still 1280x700 at 0,0/u);
  const failing = await fitLog({ place: "exit 1" });
  assert.equal(failing.length, 2, failing.join("\n"));
  assert.match(failing[0] ?? "", /place-window\.py failed/u);
});

test("a window wider than a phone's screen becomes as narrow as the screen", async () => {
  const wide = box(-41, 945, 1440);
  assert.match((await fitLog({ screen: PHONE, window: wide }))[0] ?? "", /still 1440x945 at 0,-41 on a 504x904 screen/u);
  // The window follows only a request for exactly the phone's size.
  const fits = await fitLog({
    screen: PHONE,
    window: `if [ -e "\${0%/*}/placed" ]; then ${box(-41, 945, 504)}; else ${wide}; fi`,
    place: `[ "$*" = "7 0 -41 504 945" ] && : > "\${0%/*}/placed"`,
  });
  assert.deepEqual(fits, []);
  // Chromium's narrowest window is left alone on a narrower screen.
  assert.deepEqual(await fitLog({ screen: 'printf "Width: 448\\nHeight: 720\\n"', window: box(-41, 761, 500) }), []);
});
