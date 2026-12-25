// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { failedDone } from "../scenes/scenes/kit.ts"
import { games, sourcePage, steamWith } from "./made-up.ts"
import { journey, SYNC_MS } from "./person.ts"

export default journey({
  id: "source-health-and-freshness",
  title: "See that a sync failed, why, and that the next one worked",
  covers: ["source-health-and-freshness"],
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
    await me.claim("why", "The failed sync's page says that it did not finish", async () => {
      await row().click()
      me.presses++
      await me.page.waitForURL(url => url.pathname.endsWith(world.seeded.runs.steam!))
      await me.sees(/Steam/)
      await me.doesNotSee("This sync finished.")
    })
    await world.nextSync("steam", games([world.word("Marble Harbor")], 2))
    await me.claim("worked", "After I press Try again, the new sync is in the history as finished", async () => {
      await me.open(sourcePage(world, "steam"))
      await me.press("Try again for Steam")
      await me.sees(world.word("Marble Harbor"), { within: SYNC_MS })
      await me.comeBack("/sync-history")
      await me.sees(/Finished · Copied/)
    })
  },
})
