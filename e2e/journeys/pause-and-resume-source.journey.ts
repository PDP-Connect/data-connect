// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { sourcePage, steamWith } from "./made-up.ts"
import { journey, type Person } from "./person.ts"

const often = (me: Person) => me.main.getByLabel("How often Steam syncs")

export default journey({
  id: "pause-and-resume-source",
  title: "Choose how often a data source syncs, pause it, and let it go on",
  covers: ["collection-schedules", "pause-and-resume-source"],
  prepare: word => [steamWith([word("Lantern Cove")])],
  async walk(me, world) {
    let chosen = ""
    await me.claim("chosen", "The time I choose is still chosen when I come back", async () => {
      await me.open(sourcePage(world, "steam"))
      await me.press(/^Schedule/, { in: me.main, role: "link" })
      chosen = await me.choose(/How often Steam syncs/, /^About every (?!hour)/)
      await me.settled()
      await me.comeBack("/schedules")
      await me.sees(chosen, { in: often(me) })
    })
    await me.claim("interval-shown", "The source tells me the same number and unit that I chose", async () => {
      const cadence = chosen.match(/^About every (\d+ (?:minutes?|hours?|days?)|day|week)(?:\s|$)/)
      if (!cadence) throw new Error(`Cannot read the chosen schedule: ${chosen}`)
      const selectedCadence = cadence[1] === "week" ? "7 days" : cadence[1].replace(/^1 (day|hour|minute)s?$/, "$1")
      await me.open(sourcePage(world, "steam"))
      await me.sees(`every ${selectedCadence}.`)
      await me.comeBack("/schedules")
    })
    await me.claim("paused", "After I pause Steam, it is still paused when I come back", async () => {
      await me.press("Pause syncing Steam")
      await me.page.getByRole("button", { exact: true, name: "Resume syncing Steam" }).waitFor()
      await me.comeBack("/data-sources")
      await me.sees("Paused")
    })
    await me.claim("resumed", "After I resume Steam, it syncs on its schedule again", async () => {
      await me.open("/schedules")
      await me.press("Resume syncing Steam")
      await me.page.getByRole("button", { exact: true, name: "Pause syncing Steam" }).waitFor()
      await me.comeBack("/data-sources")
      await me.sees("Syncing on a schedule")
      await me.doesNotSee("Paused")
    })
  },
})
