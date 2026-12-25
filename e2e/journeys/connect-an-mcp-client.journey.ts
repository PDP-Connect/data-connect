// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { MadeUpApp } from "./made-up-app.ts"
import { steamWith } from "./made-up.ts"
import { journey } from "./person.ts"

export default journey({
  id: "connect-an-mcp-client",
  title: "Give an app the address, allow it, and see it read my data",
  covers: ["connect-an-mcp-client"],
  prepare: word => [steamWith([word("Lantern Cove")])],
  async walk(me, world) {
    const address = await me.claim("address", "Connect an app shows me an address to give to my app", async () => {
      await me.open("/connect-an-app")
      await me.press(/^Another app/, { role: "link" })
      return (await me.main.getByLabel("Server address", { exact: true }).innerText()).trim()
    })
    const app = await MadeUpApp.start(world.word("Reading Club"), address)
    try {
      await me.claim("asks", "My app follows that address to a page where I choose what it may read", async () => {
        await me.open(await app.permissionPage())
        await me.page.locator('[data-hydrated="true"]').waitFor()
        await me.sees(app.name, { in: me.page.locator("body") })
      })
      await me.claim("allowed", "After I allow Steam, my app can read my game", async () => {
        await me.press("Steam", { role: "checkbox" })
        await me.press("This is what I want to share.", { role: "checkbox" })
        await me.press("Allow")
        await app.signIn()
        const read = await app.reads("owned_games")
        if (!read.includes(world.word("Lantern Cove"))) throw new Error(`The app read: ${read.slice(0, 400)}`)
      })
    } finally {
      app.stop()
    }
    await me.claim("listed", "The app is in Apps when I come back", async () => {
      await me.comeBack("/apps")
      await me.sees(app.name)
    })
  },
})
