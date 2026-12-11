// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Scene clock, loaded with `node --import` into the scene server and the
 * console: `Date` reads real time plus an offset kept in SCENE_CLOCK_FILE
 * (`{"offsetMs": n}`). A scene sets the offset to place its runs on past days
 * or to move past a schedule's interval, like a payment provider's test clock.
 * Timers keep real time. Without SCENE_CLOCK_FILE nothing changes.
 * Known gap: SQLite `datetime('now')` defaults still read real time.
 */

import { readFileSync, statSync } from "node:fs"

const file = process.env.SCENE_CLOCK_FILE
if (file) {
  const RealDate = Date
  const realNow = RealDate.now.bind(RealDate)
  let offset = 0
  let checkedAt = 0
  let seenMtime = -1
  const now = () => {
    const real = realNow()
    if (real - checkedAt > 100) {
      checkedAt = real
      try {
        const { mtimeMs } = statSync(file)
        if (mtimeMs !== seenMtime) {
          seenMtime = mtimeMs
          offset = Number(JSON.parse(readFileSync(file, "utf8")).offsetMs) || 0
        }
      } catch {
        // No file yet: real time.
      }
    }
    return real + offset
  }
  function SceneDate(...args) {
    if (!new.target) return new RealDate(now()).toString()
    return Reflect.construct(RealDate, args.length > 0 ? args : [now()], new.target)
  }
  Object.setPrototypeOf(SceneDate, RealDate)
  SceneDate.prototype = RealDate.prototype
  // Own copies, not inherited: Next.js wraps Date by copying its own properties.
  SceneDate.now = now
  SceneDate.parse = RealDate.parse
  SceneDate.UTC = RealDate.UTC
  globalThis.Date = SceneDate
}
