// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { steamWith } from "./made-up.ts"
import { journey } from "./person.ts"

export default journey({
  id: "audit-history",
  title: "See which app read my data, and that it read again",
  covers: ["audit-history"],
  prepare: word => [
    steamWith([word("Lantern Cove")]),
    { request: { as: "app", client: word("Reading Club"), source: "steam", streams: ["owned_games"] } },
  ],
  async walk(me, world) {
    const app = world.word("Reading Club")
    const key = await world.seeded.approveRequest("app")
    await world.seeded.readAsApp(key, "owned_games")
    await me.claim("read", "Activity names the app that read my Steam data", async () => {
      await me.open("/")
      await me.press("Apps", { role: "link" })
      await me.press("Activity", { role: "link" })
      await me.sees(`${app} read Steam`)
    })
    await world.seeded.readAsApp(key, "owned_games")
    await me.claim("read-again", "When I come back, Activity counts the second read", async () => {
      await me.comeBack("/activity")
      await me.sees(new RegExp(`${app} read Steam\\s·\\s2\\stimes`))
    })
    const additional = 50
    for (let i = 0; i < additional; i++) {
      await world.seeded.readAsApp(key, "owned_games")
    }
    const readCount = 2 + additional
    await me.claim("more", "Show more brings in the rest of this day and counts every read", async () => {
      await me.comeBack("/activity")
      await me.press(new RegExp(`${app} read Steam`), { role: "link", in: me.main })
      await me.sees("Totals appear after all of this day’s reads have loaded.")
      await me.press("Show more")
      await me.sees(new RegExp(`·\\s${readCount}\\stimes\\b`))
      await me.doesNotSee("Show more")
      await me.doesNotSee("Totals appear after all of this day’s reads have loaded.")
    })
  },
})
