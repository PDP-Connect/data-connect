// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { NAV_GROUPS } from "@pdpp/brand-react/navigation"
import {
  DEVELOPER_MODE_STORAGE_KEY,
  persistDeveloperMode,
  readDeveloperMode,
} from "../lib/source-setup-development.ts"

const PANEL_FILE = fileURLToPath(
  new URL("../sources/add/local-connector-sources-panel.tsx", import.meta.url)
)
const SETTING_FILE = fileURLToPath(
  new URL("./developer-mode-setting.tsx", import.meta.url)
)

test("developer mode is off by default and persists with the existing local-storage convention", () => {
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => values.delete(key),
    setItem: (key: string, value: string) => values.set(key, value),
  }

  assert.equal(readDeveloperMode(storage), false)
  persistDeveloperMode(storage, true)
  assert.equal(values.get(DEVELOPER_MODE_STORAGE_KEY), "true")
  assert.equal(readDeveloperMode(storage), true)
  persistDeveloperMode(storage, false)
  assert.equal(values.has(DEVELOPER_MODE_STORAGE_KEY), false)
  assert.equal(readDeveloperMode(storage), false)
})

test("developer-only data sources share one settings gate", async () => {
  const [panel, setting, page] = await Promise.all([
    readFile(PANEL_FILE, "utf8"),
    readFile(SETTING_FILE, "utf8"),
    readFile(new URL("./for-developers/page.tsx", import.meta.url), "utf8"),
  ])

  assert.match(panel, /if \(!developerMode\) \{/)
  // The shared Switch passes the next value, so the setting hands it the setter directly.
  assert.match(setting, /onChange=\{setDeveloperMode\}/)
  // RAISE-RULES.md 4: visible copy uses plain words for development data sources.
  assert.ok(setting.includes("Experimental data sources"))
  assert.match(setting, /in-development data sources/)
  assert.match(page, /<DeveloperModeSetting \/>/)
  // DIRECTION.md "The frame and the menu": Settings is a menu item with an icon and children.
  const settings = NAV_GROUPS.flatMap(({ items }) => items).find(({ href }) => href === "/settings")
  assert.ok(settings)
  assert.equal(settings.label, "Settings")
  assert.equal(settings.icon, "settings")
  assert.ok(settings.children?.length)
})
