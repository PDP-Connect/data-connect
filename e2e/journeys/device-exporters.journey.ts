// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { enrollPracticeCollector } from "../scenes/practice-collector.ts"
import type { Stack } from "../scenes/stack.ts"
import { journey, SYNC_MS } from "./person.ts"

export default journey({
  id: "device-exporters",
  title: "Copy data from the Codex on my computer",
  covers: ["device-exporters"],
  prepare: () => [{ register: ["codex"] }, { catalog: [{ available: "1.0.0", connector: "codex", installed: "1.0.0" }] }],
  async walk(me, world) {
    const feature = "Data sources that copy from your own devices"
    const message = world.word("The book drop closes at six")
    await me.claim("turned-on", "The switch in Settings stays on", async () => {
      await me.open("/settings")
      await me.press(new RegExp(feature), { role: "switch" })
      await me.page.getByRole("switch", { checked: true, name: feature }).waitFor()
      await me.comeBack("/settings")
      await me.page.getByRole("switch", { checked: true, name: feature }).waitFor()
    })
    await me.claim("code", "Adding Codex gives me a command to run on that computer", async () => {
      await me.open("/data-sources/add/codex")
      await me.press("Set up on this computer")
      await me.page.getByRole("button", { exact: true, name: "Copy setup command" }).waitFor()
    })
    await me.claim("accepted", "The command works there, and I see its message when I come back", async () => {
      // Presses "Copy setup command", then does what the program on the other computer does with it.
      const records = [{ data: { content: message, id: "m1", role: "user", session_id: "s1" }, key: "m1", stream: "messages" }]
      await enrollPracticeCollector(me.page, { asUrl: world.asUrl } as Stack, records, Date.now())
      me.presses++
      await me.sees("See your data", { within: SYNC_MS })
      await me.comeBack("/explore")
      await me.sees(message)
    })
  },
})
