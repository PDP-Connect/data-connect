// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { failedDone } from "../scenes/scenes/kit.ts"
import { games, sourcePage, steamWith } from "./made-up.ts"
import { journey, SYNC_MS } from "./person.ts"

const timeZone = "Asia/Tokyo"

function clockWords(from: number, to: number): RegExp {
  const words = new Set<string>()
  const firstMinute = Math.floor(from / 60_000) - 1
  const lastMinute = Math.floor(to / 60_000) + 1
  for (let minute = firstMinute; minute <= lastMinute; minute++) {
    const at = new Date(minute * 60_000)
    for (const options of [{ locale: "en-US", hour12: true }, { locale: "en-GB", hour12: false }]) {
      const clock = new Intl.DateTimeFormat(options.locale, {
        timeZone,
        hour: "numeric",
        minute: "2-digit",
        hour12: options.hour12,
      }).format(at)
      words.add(clock.replace(/\s+/g, "\\s*"))
    }
  }
  return new RegExp(`(?:^|\\s)(?:${[...words].join("|")})(?=\\s|$)`, "i")
}

export default journey({
  id: "source-health-and-freshness",
  title: "See that a sync failed, why, and that the next one worked",
  covers: ["source-health-and-freshness"],
  timeZone,
  prepare: word => [
    steamWith([word("Lantern Cove")]),
    { run: "steam", script: { messages: [failedDone("upstream_unavailable", "Steam answered 503", 0, true)] }, via: "owner" },
  ],
  async walk(me, world) {
    const row = () => me.main.locator(`a[href*="${world.seeded.runs.steam}"]`).first()
    await me.claim("failed", "Sync history does not call the failed sync finished", async () => {
      await me.open("/sync-history")
      await me.sees("Steam", { in: row() })
      await me.doesNotSee(/Finished|Copied/, { in: row() })
    })
    await me.claim("why", "The failed sync's page says that it could not finish, and why", async () => {
      await row().click()
      me.presses++
      await me.page.waitForURL(url => url.pathname.endsWith(world.seeded.runs.steam!))
      await me.sees("It could not finish: Steam was not available.")
    })
    await world.nextSync("steam", games([world.word("Marble Harbor")], 2))
    let startedAt = 0
    let finishedAt = 0
    await me.claim("worked", "After I press Try again, the new sync is in the history as finished", async () => {
      await me.open(sourcePage(world, "steam"))
      startedAt = Date.now()
      await me.press("Try again for Steam")
      await me.sees(world.word("Marble Harbor"), { within: SYNC_MS })
      finishedAt = Date.now()
      await me.comeBack("/sync-history")
      await me.sees(/Finished · Copied/)
    })
    await me.claim("when", "Sync history shows the clock time in my time zone", async () => {
      const row = me.main.getByRole("link", { name: /^Steam/ }).filter({ hasText: /Finished · Copied/ }).first()
      await me.sees(clockWords(startedAt, finishedAt), { in: row })
    })
  },
})
