// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { autostartStatePath, createAutostartStore } from "../server/autostart-store.ts"

const commandId = "ast_" + "a".repeat(22)
async function fixture(t: TestContext, fields: Record<string, unknown> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "autostart-pending-fixture-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await mkdir(join(directory, "autostart-commands"))
  const now = new Date().toISOString()
  await writeFile(autostartStatePath(directory), JSON.stringify({
    enabled: false, error: null, observedAt: now, revision: "fixture",
  }))
  await writeFile(join(directory, "autostart-commands", commandId + ".json"), JSON.stringify({
    commandId, kind: "set_autostart_enabled", desiredEnabled: true, createdAt: now, status: "accepted",
    ...fields,
  }))
  return createAutostartStore(directory)
}

test("autostart does not show pending for a command the desktop will never process", async t => {
  for (const fields of [{ kind: "removed_autostart_command" }, { commandId: "ast_" + "b".repeat(22) }]) {
    assert.deepEqual(await (await fixture(t, fields)).load(), {
      enabled: false, error: null, pending: false,
    })
  }
})

test("autostart still reports a recognized unprocessed command as pending", async t => {
  assert.equal((await (await fixture(t)).load()).pending, true)
})
