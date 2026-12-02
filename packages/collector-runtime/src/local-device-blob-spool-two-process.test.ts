// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { LocalDeviceBlobSpool } from "./local-device-blob-spool.ts";

it("protects same-host writers and reclaims dead writers; cross-host writers only have the age gate", async () => {
  const root = mkdtempSync(join(tmpdir(), "spool-process-"));
  const child = fork(
    fileURLToPath(new URL("./local-device-blob-spool-two-process-helper.mjs", import.meta.url)),
    [root],
    {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    }
  );
  try {
    const [ready] = (await once(child, "message")) as [{ temp: string }];
    const temp = join(root, "tmp", ready.temp);
    assert.ok(existsSync(temp));
    const sweeper = new LocalDeviceBlobSpool({ root });
    const removed = await sweeper.sweepTemp(0);
    const survives = existsSync(temp);
    if (process.platform === "linux") {
      const reused = join(root, "tmp", `spool-${child.pid}-00000000-0000-0000-0000-000000000000_1-1-old`);
      writeFileSync(reused, "orphan from another incarnation");
      assert.equal(await sweeper.sweepTemp(0), 1);
      assert.equal(existsSync(reused), false);
    }
    child.send("release");
    const [result] = (await once(child, "message")) as [{ entry?: { sha256: string }; error?: string }];
    assert.equal(removed, 0);
    assert.ok(survives);
    assert.equal(result.error, undefined);
    assert.ok(result.entry);
    assert.equal(readFileSync(sweeper.pathFor(result.entry.sha256), "utf8"), "first second");
    const dead = join(root, "tmp", "spool-99999999-1-dead");
    writeFileSync(dead, "orphan");
    assert.equal(await sweeper.sweepTemp(0), 1);
  } finally {
    if (child.connected) {
      child.disconnect();
    }
    child.kill();
    rmSync(root, { force: true, recursive: true });
  }
});
