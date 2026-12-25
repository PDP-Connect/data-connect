// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { steamWith } from "./made-up.ts"
import { journey } from "./person.ts"

export default journey({
  id: "grants",
  title: "See which apps can read my data, and stop one",
  covers: ["grants"],
  prepare: word => [
    steamWith([word("Lantern Cove")]),
    { request: { as: "club", client: word("Reading Club"), source: "steam", streams: ["owned_games"] } },
    { grant: { as: "planner", client: word("Trip Planner"), source: "steam", streams: ["owned_games"] } },
  ],
  async walk(me, world) {
    const club = world.word("Reading Club")
    const planner = world.word("Trip Planner")
    const key = await world.seeded.approveRequest("club")
    const read = () => fetch(`${world.rsUrl}/v1/streams/owned_games/records`, { headers: { Authorization: `Bearer ${key}` } })
    await me.claim("listed", "Apps lists both apps that can read my data", async () => {
      await me.open("/")
      await me.press("Apps", { role: "link" })
      await me.sees(club)
      await me.sees(planner)
    })
    await me.claim("what", "The app's page says what it can read, and it can read my game", async () => {
      await me.press(new RegExp(club), { in: me.main, role: "link" })
      await me.sees("What it can read")
      await me.sees("Steam")
      if (!(await (await read()).text()).includes(world.word("Lantern Cove"))) throw new Error("The app cannot read my game")
    })
    await me.claim("removed", "After I remove its access, the app can no longer read", async () => {
      await me.press(/^More actions for Allowed/)
      await me.press(new RegExp(`^Remove ${club}`), { role: "menuitem" })
      const question = me.page.getByRole("alertdialog")
      await me.press(/keep/i, { in: question, role: "radio" })
      await me.press("Remove approval", { in: question })
      await question.waitFor({ state: "hidden" })
      await me.comeBack("/apps")
      await me.sees("1 app no longer has access")
      await me.sees(planner)
      const { status } = await read()
      if (status !== 401 && status !== 403) throw new Error(`The app still reads my data (${status})`)
    })
  },
})
