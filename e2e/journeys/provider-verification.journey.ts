// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { failedDone } from "../scenes/scenes/kit.ts"
import { repository, sourcePage } from "./made-up.ts"
import { journey, SYNC_MS, type World } from "./person.ts"

const named = (word: World["word"], name: string) => word(name).replace(" ", "-")

export default journey({
  id: "provider-verification",
  title: "Learn that my key stopped working, and give a new one",
  covers: ["provider-verification"],
  prepare: word => [
    { as: "github", connect: "github", first: repository(named(word, "lantern")) },
    { run: "github", script: { messages: [failedDone("invalid_credentials", "GitHub rejected the token")] }, via: "owner" },
  ],
  async walk(me, world) {
    await me.claim("told", "Home tells me that GitHub needs me", async () => {
      await me.open("/")
      await me.sees("Needs you")
      await me.sees(/GitHub no longer accepts the saved key/)
    })
    await world.nextSync("github", repository(named(world.word, "marble")))
    await me.claim("repaired", "After I give a new key, GitHub copies my new repository", async () => {
      await me.open(sourcePage(world, "github"))
      const again = me.main.getByRole("link", { name: "Enter the key again" }).or(me.main.getByRole("button", { name: "Enter the key again" }))
      await again.first().click()
      me.presses++
      await me.type(/GitHub personal access token/, "another-made-up-key")
      await me.press("Reconnect GitHub")
      await me.page.waitForURL(url => url.pathname.startsWith("/connect/status/"), { timeout: SYNC_MS })
      await me.open(sourcePage(world, "github"))
      await me.sees(named(world.word, "marble"), { within: SYNC_MS })
    })
    await me.claim("quiet", "Home no longer asks when I come back", async () => {
      await me.comeBack("/")
      await me.sees(named(world.word, "marble"))
      await me.doesNotSee(/GitHub no longer accepts the saved key/)
    })
  },
})
