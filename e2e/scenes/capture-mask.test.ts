// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Risk: a scene picture is kept from a page whose keys (an invitation's token, a recovery code) were not masked,
 * because masking failed, the page navigated, a rerender brought a key back, a picture had no mask step at all, or
 * the run stopped after the picture but before its check. Oracle: a stand-in page that records every mask, check,
 * measurement and picture, with no browser and no keys in it. Each picture must sit between two confirmed masks,
 * and reach the run folder only after the second; when a mask cannot be confirmed, no picture file may exist.
 */

import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import type { Page } from "playwright"
// A namespace import, so this file also loads (and each test fails on its own) against an older shoot.ts.
import * as shoot from "./shoot.ts"

const captureShots = (...args: Parameters<typeof shoot.captureShots>) => shoot.captureShots(...args)
const writeCheckedPicture = (...args: Parameters<typeof shoot.writeCheckedPicture>) => shoot.writeCheckedPicture(...args)

type Found = { masked: number; left: number }
type MaskAnswer = Found | Error | (() => Promise<Found>)
const NAVIGATED = () => new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation")
// Matched by name, for the same reason.
const UNMASKED = { name: "UnmaskedPageError" }
const CLEAN: MaskAnswer = { masked: 0, left: 0 }

let dir = ""
beforeEach(() => {
  dir = mkdtempSync(join(process.env.TEST_TMPDIR ?? join(homedir(), ".tmp"), "scenes-capture-mask-"))
})
afterEach(() => rmSync(dir, { force: true, recursive: true }))

/**
 * A page that answers the n-th sweep with `answers[n]` (the last answer repeats; a function answers later) and hides
 * `hidden` pixels below the fold. Each step records the files already in the run folder.
 */
function standInPage(answers: MaskAnswer[], hidden = 0) {
  const steps: string[] = []
  const published: string[][] = []
  let sweeps = 0
  const page = {
    evaluate: async (fn: unknown, arg?: unknown) => {
      if (typeof fn === "string") return true
      if (Array.isArray(arg)) {
        steps.push(arg[4] ? "mask" : "check")
        published.push(readdirSync(dir))
        const answer = answers[Math.min(sweeps++, answers.length - 1)]!
        if (answer instanceof Error) throw answer
        return typeof answer === "function" ? answer() : answer
      }
      steps.push("measure")
      return hidden
    },
    screenshot: async (options: { fullPage?: boolean; path?: string }) => {
      assert.equal(options.path, undefined, "a picture goes to memory first, never straight to the run folder")
      steps.push(options.fullPage ? "picture whole" : "picture")
      return Buffer.from("picture")
    },
    setViewportSize: async () => {
      steps.push("resize")
    },
    waitForLoadState: async () => {
      steps.push("load")
    },
  }
  return { page: page as unknown as Page, published, steps }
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
  assert.ok(steps.indexOf("resize") < steps.lastIndexOf("picture whole"), steps.join(", "))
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
  assert.deepEqual(steps.slice(0, 4), ["mask", "load", "mask", "picture"])
  eachPictureBetweenMasks(steps)
})

test("a key the page will not give up withholds the picture", async () => {
  const { page, steps } = standInPage([{ masked: 1, left: 1 }])
  await assert.rejects(captureShots(page, viewport, files()), UNMASKED)
  assert.equal(steps.some(step => step.startsWith("picture")), false, steps.join(", "))
})

test("a key that came back while the picture was taken keeps that picture out of the run folder", async () => {
  const { page } = standInPage([{ masked: 1, left: 0 }, { masked: 1, left: 0 }])
  await assert.rejects(captureShots(page, viewport, files()), UNMASKED)
  assert.deepEqual(readdirSync(dir), [])
})

test("a picture reaches the run folder only after the check that follows it passes", async () => {
  const { page, published, steps } = standInPage([CLEAN], 0)
  await captureShots(page, viewport, files())
  assert.deepEqual(steps.slice(0, 3), ["mask", "picture", "mask"])
  // Sweep 1 is the check after the first picture; sweep 2 the mask before the second.
  assert.deepEqual(published[1], [], "nothing is in the run folder while the first picture is checked")
  assert.deepEqual(published[2], ["first.png"])
  assert.deepEqual(readdirSync(dir).sort(), ["first.png", "full.png"])
})

test("a run stopped between the picture and its check leaves nothing in the run folder", async () => {
  let stop: (error: Error) => void = () => {}
  const held = () => new Promise<Found>((_resolve, reject) => { stop = reject })
  const { page, steps } = standInPage([CLEAN, held])
  const shooting = captureShots(page, viewport, files())
  const outcome = shooting.then(() => null, (error: Error) => error)
  for (let turn = 0; steps.length < 3 && turn < 1000; turn++) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(steps, ["mask", "picture", "mask"])
  assert.deepEqual(readdirSync(dir), [], "the picture is taken but its check has not answered")
  stop(new Error("Target page, context or browser has been closed"))
  assert.equal((await outcome)?.name, "UnmaskedPageError")
  assert.deepEqual(readdirSync(dir), [])
})

test("a check that throws after the picture leaves nothing in the run folder", async () => {
  const { page } = standInPage([CLEAN, new Error("something else went wrong")])
  await assert.rejects(captureShots(page, viewport, files()), UNMASKED)
  assert.deepEqual(readdirSync(dir), [])
})

test("a page a person is still using is checked, never masked, and has no picture while it shows a key", async () => {
  const file = join(dir, "001.png")
  const showsKey = standInPage([{ masked: 0, left: 1 }])
  await assert.rejects(writeCheckedPicture(showsKey.page, file, { mask: false }), UNMASKED)
  assert.deepEqual(showsKey.steps, ["check"])
  assert.equal(existsSync(file), false)
  const clean = standInPage([CLEAN])
  await writeCheckedPicture(clean.page, file, { mask: false })
  assert.deepEqual(clean.steps, ["check", "picture", "check"])
  assert.equal(existsSync(file), true)
})
