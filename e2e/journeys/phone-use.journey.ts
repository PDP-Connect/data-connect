// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { steamWith } from "./made-up.ts"
import { journey, PHONE } from "./person.ts"

export default journey({
  id: "phone-use",
  title: "Get to my data sources on a phone",
  covers: ["phone-use"],
  prepare: word => [steamWith([word("Lantern Cove")])],
  size: PHONE,
  async walk(me, world) {
    await me.claim("menu", "The menu button opens the menu, and it takes me to Data sources", async () => {
      await me.open("/")
      await me.press("Open navigation")
      await me.press("Data sources", { in: me.page.getByRole("dialog", { name: "Primary navigation" }), role: "link" })
      await me.page.waitForURL(/\/data-sources/)
      await me.sees("Steam")
    })
    await me.claim("fits", "Steam's page fits the screen when I come back, and shows my game", async () => {
      await me.press(/Steam/, { in: me.main, role: "link" })
      await me.page.waitForURL(/\/data-sources\/cin_/)
      await me.comeBack()
      await me.sees(world.word("Lantern Cove"))
      const wide = await me.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      if (wide > 1) throw new Error(`The page is ${wide} pixels wider than the screen`)
    })
  },
})
