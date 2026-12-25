// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { games, sourcePage, steamWith } from "./made-up.ts"
import { journey, SYNC_MS } from "./person.ts"

export default journey({
  id: "source-run-actions",
  title: "Sync now, and get what is new",
  covers: ["source-run-actions"],
  prepare: word => [steamWith([word("Lantern Cove")])],
  async walk(me, world) {
    await world.nextSync("steam", games([world.word("Marble Harbor")], 2))
    await me.claim("started", "Sync now says that the sync started", async () => {
      await me.open(sourcePage(world, "steam"))
      await me.sees(world.word("Lantern Cove"))
      await me.doesNotSee(world.word("Marble Harbor"))
      await me.press("Sync now for Steam")
      await me.sees("Sync started.", { in: me.page.locator("body") })
    })
    await me.claim("arrived", "The new game arrives, and is there when I come back", async () => {
      await me.sees(world.word("Marble Harbor"), { within: SYNC_MS })
      await me.comeBack()
      await me.sees(world.word("Marble Harbor"))
    })
  },
})
