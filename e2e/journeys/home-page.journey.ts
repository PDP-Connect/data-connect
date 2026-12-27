// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { games, steamWith } from "./made-up.ts"
import { journey, SYNC_MS } from "./person.ts"

export default journey({
  id: "home-page",
  title: "See what is new in my data today, now and later",
  covers: ["home-page"],
  prepare: word => [
    steamWith([word("Lantern Cove")]),
    { grant: { as: "app", client: word("Reading Club"), source: "steam", streams: ["owned_games"] } },
  ],
  async walk(me, world) {
    const gamesRow = () => me.main.locator('a[href*="stream=owned_games"]').filter({ visible: true }).first()
    await me.claim("today", "Home shows the game that was just copied and the app that can read it", async () => {
      await me.open("/")
      await me.sees("New in your data")
      await me.sees(world.word("Lantern Cove"))
      await me.sees(world.word("Reading Club"))
    })
    await world.nextSync("steam", games([world.word("Lantern Cove"), world.word("Marble Harbor")]))
    await me.claim("count", "The page of the data source counts the one game that was copied", async () => {
      await me.press(/^Steam/, { in: me.main, role: "link" })
      await me.sees(/\b1 record\b/, { in: gamesRow() })
      await me.comeBack("/")
    })
    await me.claim("new", "After the next sync, Home shows the new game when I come back", async () => {
      await me.press(/^Steam/, { in: me.main, role: "link" })
      await me.press("Sync now for Steam")
      await me.sees(world.word("Marble Harbor"), { within: SYNC_MS })
      await me.comeBack("/")
      await me.sees(world.word("Marble Harbor"))
    })
    await me.claim("count-after", "The page of the data source counts both games after the next sync", async () => {
      await me.press(/^Steam/, { in: me.main, role: "link" })
      await me.sees(/\b2 records\b/, { in: gamesRow() })
    })
  },
})
