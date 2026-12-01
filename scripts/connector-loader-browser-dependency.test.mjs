// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vitest"

const bootstrap = new URL(
  "../pdpp-runtime/connector-loader-bootstrap.mjs",
  import.meta.url
).href

test("an unavailable browser dependency does not break a non-browser connector", ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "pdpp-loader-"))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, "package.json"), "{}")

  const load = statement =>
    spawnSync(
      process.execPath,
      ["--import", bootstrap, "--input-type=module", "-e", statement],
      {
        encoding: "utf8",
        env: { ...process.env, DATACONNECT_PDPP_RUNTIME_ROOT: root },
      }
    )

  const nonBrowser = load('import "node:assert/strict"; console.log("started")')
  assert.equal(nonBrowser.status, 0, nonBrowser.stderr)
  assert.equal(nonBrowser.stdout.trim(), "started")

  const browser = load('await import("patchright")')
  assert.notEqual(browser.status, 0)
  assert.match(browser.stderr, /patchright/)
})
