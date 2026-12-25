// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { journey } from "./person.ts"

export default journey({
  id: "owner-login-lifecycle",
  title: "Sign in, stay signed in, and sign out so nobody else gets in",
  covers: ["owner-login-lifecycle"],
  signedOut: true,
  async walk(me, world) {
    const page = () => me.page.locator("body")
    await me.claim("refused", "A wrong password does not let me in", async () => {
      await me.open("/")
      await me.sees("Use your password to continue.", { in: page() })
      await me.type(/^Password$/, "not the password")
      await me.press("Sign in")
      await me.settled()
      await me.open("/")
      await me.sees("Use your password to continue.", { in: page() })
    })
    await me.claim("signed-in", "My password lets me in, and I stay signed in", async () => {
      await me.type(/^Password$/, world.password)
      await me.press("Sign in")
      await me.page.waitForURL(url => !url.pathname.startsWith("/owner/login"))
      await me.comeBack("/data-sources")
      await me.sees("Data sources")
    })
    await me.claim("signed-out", "After I sign out, the app asks for the password again", async () => {
      await me.page.locator('details:visible:has(form[action="/owner/logout"]) > summary').click()
      await me.press("Sign out")
      await me.sees("Use your password to continue.", { in: page() })
      await me.comeBack("/data-sources")
      await me.sees("Use your password to continue.", { in: page() })
    })
  },
})
