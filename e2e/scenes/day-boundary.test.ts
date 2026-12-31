// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import { waitForOneDay } from "./day-boundary.ts"

const page = (expect: string, also: string[] = []) => ({ pages: [{ also, expect, path: "/" }] })
const at = (time: string) => Date.parse(`2026-12-30T${time}Z`)

test("a scene that counts today's records never runs across midnight", () => {
  const scene = page("New in your data", ["6 new records today from 2 data sources."])
  assert.equal(waitForOneDay(scene, at("23:59:48.000")), 12_000)
  assert.equal(waitForOneDay(scene, at("23:58:00.000")), 0)
  assert.equal(waitForOneDay(scene, at("00:00:00.000")), 0)
})
test("every other scene starts at once", () => {
  assert.equal(waitForOneDay(page("Data sources"), at("23:59:48.000")), 0)
})
