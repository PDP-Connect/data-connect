// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { journey } from "./person.ts"

export default journey({
  id: "settings",
  title: "Set my name and see it stay",
  covers: ["settings"],
  async walk(me, world) {
    const name = world.word("Sam Rivera")
    await me.claim("saved", "DataConnect says that my name is saved", async () => {
      await me.open("/settings")
      await me.press(/^My sign-in/, { role: "link" })
      await me.type("Your name", name)
      await me.press("Save", { in: me.main })
      await me.sees("Saved.")
    })
    await me.claim("kept", "My name is still there when I come back", async () => {
      await me.comeBack("/settings/password-and-sign-in")
      const kept = await me.main.getByLabel("Your name", { exact: true }).inputValue()
      if (kept !== name) throw new Error(`Your name shows "${kept}"`)
    })
  },
})
