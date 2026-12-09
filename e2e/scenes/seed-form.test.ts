// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test, type TestContext } from "node:test"
import type { BrowserContext } from "playwright"
import { defineScene } from "./scene-types.ts"
import { seedScene } from "./seed.ts"
import type { Stack } from "./stack.ts"
import { DEFAULT_DIALS, writeDials } from "./world/dials.ts"

const origin = "http://127.0.0.1:18700"
const formPath = "/data-sources/add/venmo"
const formScene = defineScene({
  id: "form-run-receipt",
  title: "Verify the run started by a submitted form",
  pages: [],
  steps: [{ form: { as: "a", button: "Connect Venmo", connector: "venmo", fill: {}, first: { messages: [] }, path: formPath } }],
})

async function submitTo(
  t: TestContext,
  destination: string,
  newRun: { id: string; connector: string; connection: string },
) {
  const scratch = mkdtempSync(join(process.env.TEST_TMPDIR ?? join(homedir(), ".tmp"), "scene-form-"))
  const dbPath = join(scratch, "world.sqlite")
  const database = new DatabaseSync(dbPath)
  t.after(() => {
    database.close()
    rmSync(scratch, { recursive: true, force: true })
  })
  writeDials(scratch, DEFAULT_DIALS)
  database.exec("CREATE TABLE run_history (run_id TEXT, connector_id TEXT, connector_instance_id TEXT, trace_id TEXT) STRICT")
  const insert = database.prepare("INSERT INTO run_history VALUES (?, ?, ?, NULL)")
  insert.run("run_previous", "venmo", "old_connection")
  const stack: Stack = {
    baseUrl: origin, asUrl: origin, rsUrl: origin, dataDir: scratch, dbPath, password: "",
    clockFile: join(scratch, "clock.json"), codeRoot: resolve(import.meta.dirname, "../.."), worldDir: scratch,
  }
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, origin + "/connectors")
    return new Response(null, { status: 201 })
  })
  let address = origin + formPath
  const context = {
    request: { fetch: async () => ({
      ok: () => true,
      status: () => 200,
      text: async () => JSON.stringify({ status: "succeeded" }),
    }) },
    async newPage() {
      return {
        async goto() {}, async waitForURL() {}, async waitForLoadState() {}, async close() {},
        url: () => address,
        getByRole() {
          return { async click() {
            insert.run(newRun.id, newRun.connector, newRun.connection)
            address = origin + destination
          } }
        },
      }
    },
  } as unknown as BrowserContext
  return seedScene(formScene, stack, context)
}

const venmoRun = { id: "run_new", connector: "venmo", connection: "new_connection" }

test("a sign-in form rejects an older completed run even if the submit starts a new one", async t => {
  await assert.rejects(submitTo(t, "/sync-history/run_previous/stream?auto_open=1", venmoRun), /already existed before submitting/)
})

test("a sign-in form follows the new run for the intended connector", async t => {
  const result = await submitTo(t, "/sync-history/run_new/stream?auto_open=1", venmoRun)
  assert.equal(result.runs.a, "run_new")
  assert.equal(result.connections.a, "new_connection")
})

test("a status URL follows its explicitly named new run and connection", async t => {
  const result = await submitTo(t, "/connect/status/new_connection?run_id=run_new", venmoRun)
  assert.equal(result.runs.a, "run_new")
  assert.equal(result.connections.a, "new_connection")
})

test("a legacy stream URL can still open the new first sync", async t => {
  const result = await submitTo(t, "/syncs/run_new/stream", venmoRun)
  assert.equal(result.runs.a, "run_new")
})

test("a status URL without a run id uses the new run on its connection", async t => {
  const result = await submitTo(t, "/connect/status/old_connection", { ...venmoRun, connection: "old_connection" })
  assert.equal(result.runs.a, "run_new")
})

test("a setup form rejects a new run for another connector", async t => {
  await assert.rejects(submitTo(t, "/sync-history/run_new/stream", { ...venmoRun, connector: "steam" }), /does not belong to the submitted connector/)
})

test("a setup form rejects a sync history page outside the sign-in stream", async t => {
  await assert.rejects(submitTo(t, "/sync-history/run_new/technical", venmoRun), /not a first-sync or sign-in page/)
})
