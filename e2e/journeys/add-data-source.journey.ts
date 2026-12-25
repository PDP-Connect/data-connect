// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { repository } from "./made-up.ts"
import { journey, SYNC_MS } from "./person.ts"

export default journey({
  id: "add-data-source",
  title: "Add GitHub, see my records, and find it again later",
  covers: ["add-data-source", "first-collection"],
  async walk(me, world) {
    const name = world.word("lantern").replace(" ", "-")
    await world.nextSync("github", repository(name))
    await me.claim("copied", "After I paste my key, DataConnect says my records were copied", async () => {
      await me.open("/sources/add")
      await me.press(/^GitHub/, { role: "link" })
      await me.press("Add GitHub")
      await me.type("GitHub personal access token", "made-up-key")
      await me.press("Connect GitHub")
      await me.sees("records were copied", { within: SYNC_MS })
    })
    await me.claim("records", "Open records shows the repository that was just copied", async () => {
      await me.press("Open records", { role: "link" })
      await me.sees(name)
    })
    await me.claim("still-there", "GitHub is in my data sources when I come back", async () => {
      await me.comeBack("/data-sources")
      await me.sees("GitHub")
      await me.press(/GitHub/, { in: me.main, role: "link" })
      await me.sees(name)
    })
    await writeFile(join(world.worldDir, "dials.json"), JSON.stringify({ catalogue: "down" }))
    await rm(join(world.dataDir, "connector-catalog-snapshot.json"), { force: true })
    await wait(1500)
    await me.claim("offline", "Without the internet, the page says why I can't add a data source", async () => {
      await me.open("/sources/add")
      await me.sees("DataConnect needs the internet to add a data source.")
    })
  },
})
