// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { steamWith } from "./made-up.ts"
import { journey } from "./person.ts"

const PAGE = "/server-checks/access-for-scripts-and-tools"


export default journey({
  id: "owner-api-credentials",
  title: "Make a key for my script, use it, and take it back",
  covers: ["owner-api-credentials"],
  prepare: word => [steamWith([word("Lantern Cove")])],
  async walk(me, world) {
    const name = world.word("Backup script")
    const read = (key: string) =>
      fetch(`${world.rsUrl}/v1/streams/owned_games/records?connection_id=${encodeURIComponent(world.seeded.connections.steam!)}`, {
        headers: { Authorization: `Bearer ${key}` },
      })
    const key = await me.claim("made", "I get a key, and my script can read my data with it", async () => {
      await me.open(PAGE)
      await me.press(/Create a token/)
      await me.type("Name", name)
      await me.press("Create a token", { in: me.main.locator("form") })
      await me.sees("Copy it now. You won’t see it again.")
      const made = (await me.main.getByLabel("Token", { exact: true }).innerText()).trim()
      const answer = await read(made)
      const text = await answer.text()
      if (!text.includes(world.word("Lantern Cove"))) throw new Error(`My script read (${answer.status}): ${text.slice(0, 300)}`)
      return made
    })
    await me.claim("copied", "Copy puts that same key in my clipboard", async () => {
      await me.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(world.baseUrl).origin })
      await me.page.evaluate(text => navigator.clipboard.writeText(text), world.word("Before copy"))
      await me.press("Copy token")
      await me.sees("Copied", { in: me.main.getByRole("button", { name: "Copy token", exact: true }) })
      const copied = await me.page.evaluate(() => navigator.clipboard.readText())
      // The key itself stays out of the message.
      if (copied !== key) throw new Error("Copy said that it copied, but the clipboard does not hold my key")
    })
    await me.claim("listed", "The key is in the list when I come back", async () => {
      await me.comeBack(PAGE)
      await me.sees(name)
    })
    await me.claim("removed", "After I remove the key, my script can no longer read", async () => {
      await me.press(new RegExp(name))
      await me.press(/^Remove/, { in: me.main })
      await me.press(/^Remove/, { in: me.page.getByRole("alertdialog") })
      await me.sees("Full access removed.")
      const answer = await read(key)
      if (answer.status !== 401 && answer.status !== 403) throw new Error(`My script still reads my data (${answer.status})`)
      await me.comeBack(PAGE)
      await me.sees("Tokens")
      await me.doesNotSee(name)
    })
  },
})
