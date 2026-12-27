// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { done } from "../scenes/scene-types.ts"
import { venmo } from "../scenes/scenes/kit.ts"
import { payment, steamWith } from "./made-up.ts"
import { journey } from "./person.ts"

export default journey({
  id: "sources-list-and-detail",
  title: "Go from my data sources to one record in one of them",
  covers: ["sources-list-and-detail", "stream-records"],
  prepare: word => [steamWith([word("Lantern Cove"), word("Marble Harbor")]), venmo("venmo", { messages: [payment("pay_1", word("Picnic baskets")), done(1)] })],
  async walk(me, world) {
    await me.claim("list", "My two data sources are in the list, and Steam opens Steam", async () => {
      await me.open("/")
      await me.press("Data sources", { role: "link" })
      await me.sees("Venmo")
      await me.press(/Steam/, { in: me.main, role: "link" })
      await me.page.waitForURL(/\/data-sources\/cin_/)
      await me.sees("What is here")
      await me.sees(world.word("Lantern Cove"))
      await me.doesNotSee(world.word("Picnic baskets"))
    })
    await me.claim("kind", "Your owned games, on the page of Steam, shows my two games in Explore", async () => {
      await me.press(/Your owned games/, { in: me.main, role: "link" })
      await me.page.waitForURL(/\/explore\?.*owned_games/)
      await me.comeBack()
      await me.sees(world.word("Lantern Cove"))
      await me.sees(world.word("Marble Harbor"))
    })
    await me.claim("records", "The sync that copied them opens a list with both games", async () => {
      await me.open("/sync-history")
      await me.main.locator(`a[href*="${world.seeded.runs.steam}"]`).first().click()
      me.presses++
      await me.press(/owned games/i, { in: me.main, role: "link" })
      await me.page.waitForURL(/\/data-sources\/cin_[^/]+\/owned_games/)
      await me.sees(world.word("Lantern Cove"))
      await me.sees(world.word("Marble Harbor"))
    })
  },
})
