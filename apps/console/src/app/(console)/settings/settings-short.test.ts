// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

// Settings is a short list: the two long blocks have their own pages and Settings keeps one row for each.
const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8")

test("Settings composes none of the moved blocks", () => {
  for (const name of ["RemoteAccessSetting", "RemoteAccessPractice", "ServerRemoteAccess", "OwnerPasswordSetting", "RecoveryKeySetting", "SignedInSessions"]) {
    if (name === "RecoveryKeySetting") continue // "This computer" keeps the recovery code.
    assert.doesNotMatch(source, new RegExp(`<${name}\\b`), `${name} must not render on Settings`)
  }
})

test("Settings has one row for each moved block, with its own page", () => {
  assert.match(source, /<RemoteAccessRow\b/)
  assert.match(source, /href="\/settings\/password-and-sign-in"[^>]*name="My sign-in"|name="My sign-in"[^>]*href="\/settings\/password-and-sign-in"/)
  assert.doesNotMatch(source, /id="remote-access"/)
  assert.doesNotMatch(source, /id="owner-password"/)
})

test("Settings shows access for scripts and More developer settings together", () => {
  const developerRows = source.split('<RowGroup label="For developers">')[1]?.split("</RowGroup>")[0]
  assert.ok(developerRows)
  assert.match(developerRows, /href="\/server-checks\/access-for-scripts-and-tools"/)
  assert.match(developerRows, /href="\/settings\/for-developers" name="More developer settings"/)
})
