// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { steamWith } from "./made-up.ts"
import { journey } from "./person.ts"

export default journey({
  id: "search",
  title: "Search for a word in my data, or for one sync",
  covers: ["search"],
  prepare: word => [steamWith([word("Lantern Cove"), word("Marble Harbor")])],
  async walk(me, world) {
    await me.claim("words", "Searching for a game shows that game and not the other", async () => {
      await me.open("/search")
      await me.type("Search by ID", world.word("Lantern Cove"))
      await me.press("Search", { in: me.main })
      await me.page.waitForURL(/\/explore/)
      await me.sees(world.word("Lantern Cove"))
      await me.doesNotSee(world.word("Marble Harbor"))
    })
    await me.claim("id", "Searching for a sync's ID opens that sync", async () => {
      const run = world.seeded.runs.steam!
      await me.comeBack("/search")
      await me.type("Search by ID", run)
      await me.press("Search", { in: me.main })
      await me.page.waitForURL(url => url.pathname.endsWith(run))
      await me.sees("Steam")
    })
  },
})
