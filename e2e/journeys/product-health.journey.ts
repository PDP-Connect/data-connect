// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { journey } from "./person.ts"

export default journey({
  id: "product-health",
  title: "Find out why DataConnect does not work at another address",
  covers: ["product-health"],
  async walk(me, world) {
    await me.claim("fine", "At the right address, Troubleshooting says that DataConnect is reached there", async () => {
      await me.open("/settings")
      await me.press(/Troubleshooting/, { role: "link" })
      await me.sees(`DataConnect is at ${world.baseUrl}`)
    })
    await me.claim("wrong-address", "At another address, it says what is wrong and which address to use", async () => {
      const other = world.baseUrl.replace("127.0.0.1", "localhost")
      await me.comeBack(`${other}/settings/troubleshooting`)
      if (await me.page.getByLabel("Password", { exact: true }).isVisible()) {
        await me.type(/^Password$/, world.password)
        await me.press("Sign in")
        await me.page.waitForURL(url => !url.pathname.startsWith("/owner/login"))
        await me.open(`${other}/settings/troubleshooting`)
      }
      await me.sees(`This browser reached DataConnect at ${other}, but DataConnect expects ${world.baseUrl}`)
    })
  },
})
