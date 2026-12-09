// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Risk: a scene picture is taken from a page whose keys (an invitation's token, a recovery code) were not masked,
 * because masking failed, the page navigated, a rerender brought a key back, or a picture had no mask step at all.
 * Oracle: a stand-in page that records every mask, measurement and picture, with no browser and no keys in it. Each
 * picture must sit between two confirmed masks; when a mask cannot be confirmed, no picture file may remain.
 */

import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import type { Page } from "playwright"
import { captureShots } from "./shoot.ts"

type MaskAnswer = { masked: number; left: number } | Error
const NAVIGATED = () => new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation")
// Matched by name, so this file also loads (and fails) against a shoot.ts without the error class.
const UNMASKED = { name: "UnmaskedPageError" }
const CLEAN: MaskAnswer = { masked: 0, left: 0 }

let dir = ""
beforeEach(() => {
  dir = mkdtempSync(join(process.env.TEST_TMPDIR ?? join(homedir(), ".tmp"), "scenes-capture-mask-"))
})
afterEach(() => rmSync(dir, { force: true, recursive: true }))

/** A page that answers the n-th mask with `answers[n]` (the last answer repeats) and hides `hidden` pixels below the fold. */
function standInPage(answers: MaskAnswer[], hidden = 0) {
  const steps: string[] = []
  let masks = 0
  const page = {
    evaluate: async (fn: unknown, arg?: unknown) => {
      if (typeof fn === "string") return true
      if (Array.isArray(arg)) {
        steps.push("mask")
        const answer = answers[Math.min(masks++, answers.length - 1)]!
        if (answer instanceof Error) throw answer
        return answer
      }
      steps.push("measure")
      return hidden
    },
    screenshot: async ({ path }: { path: string }) => {
      steps.push(`picture ${basename(path)}`)
      writeFileSync(path, "picture")
    },
    setViewportSize: async () => {
      steps.push("resize")
    },
    waitForLoadState: async () => {
      steps.push("load")
    },
  }
  return { page: page as unknown as Page, steps }
}

const files = () => ({ first: join(dir, "first.png"), full: join(dir, "full.png") })
const viewport = { height: 844, width: 390 }

function eachPictureBetweenMasks(steps: string[]) {
  const pictures = steps.flatMap((step, i) => (step.startsWith("picture") ? [i] : []))
  assert.equal(pictures.length, 2, steps.join(", "))
  for (const i of pictures) assert.deepEqual([steps[i - 1], steps[i + 1]], ["mask", "mask"], `${steps[i]} in: ${steps.join(", ")}`)
}

test("a short page's second picture is masked right before it and confirmed right after it", async () => {
  const { page, steps } = standInPage([CLEAN], 0)
  const shots = await captureShots(page, viewport, files())
  assert.equal(shots.fullPicture, false)
  eachPictureBetweenMasks(steps)
})

test("a tall page's whole-page picture is masked after the window grows", async () => {
  const { page, steps } = standInPage([CLEAN], 600)
  const shots = await captureShots(page, viewport, files())
  assert.equal(shots.fullPicture, true)
  eachPictureBetweenMasks(steps)
  assert.ok(steps.indexOf("resize") < steps.lastIndexOf("picture full.png"), steps.join(", "))
})

test("a page that keeps navigating while it is masked is not photographed", async () => {
  const { page, steps } = standInPage([NAVIGATED()])
  await assert.rejects(captureShots(page, viewport, files()), UNMASKED)
  assert.deepEqual(steps, ["mask", "load", "mask"])
  assert.equal(existsSync(files().first), false)
})

test("a page that navigated once is masked again after it loads, then photographed", async () => {
  const { page, steps } = standInPage([NAVIGATED(), CLEAN], 0)
  await captureShots(page, viewport, files())
  assert.deepEqual(steps.slice(0, 4), ["mask", "load", "mask", "picture first.png"])
  eachPictureBetweenMasks(steps)
})

test("a key the page will not give up withholds the picture", async () => {
  const { page, steps } = standInPage([{ masked: 1, left: 1 }])
  await assert.rejects(captureShots(page, viewport, files()), UNMASKED)
  assert.equal(steps.some(step => step.startsWith("picture")), false, steps.join(", "))
})

test("a key that came back while the picture was taken deletes that picture", async () => {
  const { page } = standInPage([{ masked: 1, left: 0 }, { masked: 1, left: 0 }])
  await assert.rejects(captureShots(page, viewport, files()), UNMASKED)
  assert.equal(existsSync(files().first), false)
})
