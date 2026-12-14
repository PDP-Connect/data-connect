// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Risk: a scene's pictures and files carry a key a person was handed (an invitation's token, a recovery code),
 * and readers learn to pass such keys around. Oracle: photograph the three People scenes that show one, then read
 * every file name and every written file under the run's folder for a token or a code in the shapes the server
 * makes. Check for the invitation mask and the non-redeemable recovery example on their intended pages. Pictures are
 * masked through the same page the text and accessibility files are read from (shoot.ts maskCapabilitiesInPage).
 */

import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, relative } from "node:path"
import { test } from "node:test"
import { PRACTICE_RECOVERY_CODE } from "./practice-recovery-code.ts"
import { scenes } from "./scenes/index.ts"
import { findChromium, shoot } from "./shoot.ts"
import { consoleBuildId, repoRoot } from "./stack.ts"

const TOKEN = /token(?:=|%3D)?[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/i
const CODE = /(?<![A-Za-z0-9])[A-HJ-NP-Z2-9]{4}(?:-[A-HJ-NP-Z2-9]{4}){4}(?![A-Za-z0-9])/

function files(root: string): string[] {
  return readdirSync(root).flatMap(name => {
    const path = join(root, name)
    return statSync(path).isDirectory() ? files(path) : [path]
  })
}

test("no invitation token or recovery code reaches a scene's files", {
  skip: !consoleBuildId(repoRoot) && "no console build",
  timeout: 600_000,
}, async () => {
  const out = mkdtempSync(join(process.env.TEST_TMPDIR ?? join(homedir(), ".tmp"), "scenes-capabilities-"))
  try {
    const chosen = scenes.filter(scene => ["accept-intro", "accept-recovery", "invite-link"].includes(scene.id))
    assert.equal(chosen.length, 3)
    const result = await shoot({
      chromium: findChromium(),
      codeRev: "capabilities-live",
      codeRoot: repoRoot,
      jobs: 1,
      loading: false,
      log: () => {},
      out,
      scenes: chosen,
      sizes: ["phone"],
      states: {},
      themes: ["light"],
    })
    assert.deepEqual(result.failures, [])
    const written = files(out)
    const words = written.filter(path => !path.endsWith(".png")).map(path => ({ path, text: readFileSync(path, "utf8") }))
    for (const path of written) {
      const name = relative(out, path)
      assert.doesNotMatch(name, TOKEN, `a file name carries an invitation token: ${name}`)
      assert.doesNotMatch(name, CODE, `a file name carries a recovery code: ${name}`)
    }
    for (const { path, text } of words) {
      assert.doesNotMatch(text, TOKEN, `${relative(out, path)} carries an invitation token`)
      assert.doesNotMatch(text, CODE, `${relative(out, path)} carries a recovery code`)
    }
    const all = words.map(({ text }) => text).join("\n")
    assert.ok(all.includes("token=•••"), "the invitation pages showed a masked token")
    const recoveryText = words.find(({ path }) => /accept-recovery.*\.txt$/.test(path))
    assert.ok(recoveryText?.text.includes(PRACTICE_RECOVERY_CODE), "the recovery page showed the fixed practice code")
    assert.ok(words.filter(({ path }) => !path.includes("accept-recovery")).every(({ text }) => !text.includes(PRACTICE_RECOVERY_CODE)))
  } finally {
    rmSync(out, { force: true, recursive: true })
  }
})
