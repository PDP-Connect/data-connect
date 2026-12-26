// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const launcher = readFileSync(new URL("../../docker/neko/start-chromium.sh", import.meta.url), "utf8");
const lifecycle = launcher.match(/^trap .* INT TERM\nwhile kill -0 .*[\s\S]*?^wait "\$\{CHROME_PID\}"$/m)?.[0];
assert.ok(lifecycle, "expected the real Chromium launcher lifecycle");

test("a requested Chromium shutdown is clean even when its child exits on SIGTERM", { timeout: 5_000, skip: process.platform === "win32" }, async (t) => {
  const proc = spawn("sh", ["-c", "set -eu\nsleep 4 &\nCHROME_PID=$!\nfit_browser_windows_to_screen() { printf 'ready\\n'; }\n" + lifecycle], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM"); });
  const done = once(proc, "exit");
  const [data] = await once(proc.stdout, "data");
  assert.match(String(data), /ready/);
  assert.ok(proc.kill("SIGTERM"), "signal only the synthetic launcher");
  assert.deepEqual(await done, [0, null]);
});

test("an unexpected Chromium failure is still visible to the supervisor", { timeout: 5_000, skip: process.platform === "win32" }, async () => {
  const proc = spawn("sh", ["-c", "set -eu\n(sh -c 'exit 23') &\nCHROME_PID=$!\nfit_browser_windows_to_screen() { :; }\n" + lifecycle], { stdio: "ignore" });
  assert.deepEqual(await once(proc, "exit"), [23, null]);
});
