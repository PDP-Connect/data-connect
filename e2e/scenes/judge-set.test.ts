// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { situationFor, writeJudgeSet } from "./judge-set.ts"

function shot(scene: string, over: Record<string, unknown> = {}) {
  return {
    fullPicture: `shots/${scene}--phone-dark--full.png`,
    journey: "j",
    loading: false,
    page: "/x",
    picture: `shots/${scene}--phone-dark.png`,
    scene,
    size: { h: 844, name: "phone", w: 390 },
    step: 1,
    text: `shots/${scene}--phone-dark.txt`,
    theme: "dark",
    title: `Title of ${scene}`,
    ...over,
  }
}

test("a scene with both pictures yields the whole-page one, under an anonymous id, with the map kept outside", () => {
  const base = mkdtempSync(join(process.env.TEST_TMPDIR ?? tmpdir(), "judge-set-"))
  const run = join(base, "run")
  mkdirSync(join(run, "shots"), { recursive: true })
  for (const name of ["a--phone-dark.png", "a--phone-dark--full.png", "a--phone-dark.txt", "b--phone-dark.png", "b--phone-dark.txt"])
    writeFileSync(join(run, "shots", name), name)
  const other = shot("c", { size: { h: 800, name: "desktop", w: 1280 } })
  writeFileSync(
    join(run, "manifest.json"),
    JSON.stringify({ shots: [shot("b", { fullPicture: "shots/b--phone-dark.png", step: 2 }), shot("a"), other] })
  )
  const out = join(base, "set")
  const { count, mapFile } = writeJudgeSet({ bar: "BAR", includeLoading: false, out, runDir: run, size: "phone", theme: "dark" })
  assert.equal(count, 2)
  assert.equal(readFileSync(join(out, "shots", "s001.png"), "utf8"), "a--phone-dark--full.png")
  assert.equal(readFileSync(join(out, "shots", "s002.png"), "utf8"), "b--phone-dark.png")
  assert.equal(readFileSync(join(out, "BAR.md"), "utf8"), "BAR")
  const listed = JSON.parse(readFileSync(join(out, "shots.json"), "utf8"))
  assert.deepEqual(listed.map((s: { id: string }) => s.id), ["s001", "s002"])
  assert.doesNotMatch(readFileSync(join(out, "shots.json"), "utf8"), /phone-dark|full\.png/)
  assert.equal(JSON.parse(readFileSync(mapFile, "utf8")).s001, "shots/a--phone-dark--full.png")
  assert.ok(!mapFile.startsWith(`${out}/`))
})

test("Remote access shots say the background service is absent in this test stack", () => {
  assert.match(situationFor({ page: "/settings/remote-access", title: "Settings" }), /background service absent in this test stack/)
  assert.equal(situationFor({ page: "/settings", title: "Settings" }), "Settings")
})
