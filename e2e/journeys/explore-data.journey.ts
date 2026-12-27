// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { steamWith } from "./made-up.ts"
import { journey } from "./person.ts"

export default journey({
  id: "explore-data",
  title: "Find one record among my data and open it",
  covers: ["explore-data"],
  prepare: word => [steamWith([word("Lantern Cove"), word("Marble Harbor")])],
  async walk(me, world) {
    const wanted = world.word("Lantern Cove")
    const other = world.word("Marble Harbor")
    await me.claim("all", "Explore shows both of my games", async () => {
      await me.open("/explore")
      await me.sees(wanted)
      await me.sees(other)
    })
    await me.claim("search", "Searching for one game leaves only that game", async () => {
      await me.type("Search your records", wanted)
      await me.page.keyboard.press("Enter")
      await me.page.waitForURL(/[?&]q=/)
      await me.sees(wanted)
      await me.doesNotSee(other)
    })
    await me.claim("same-later", "The same search shows the same game when I come back", async () => {
      await me.comeBack()
      await me.sees(wanted)
      await me.doesNotSee(other)
    })
    await me.claim("open", "Opening the game shows what was copied about it", async () => {
      await me.main.getByText(wanted).filter({ visible: true }).first().click()
      me.presses++
      await me.page.waitForURL(/peek=|data-sources/)
      await me.sees(/play\s?time/i, { in: me.page.locator("body") })
    })
  },
})
