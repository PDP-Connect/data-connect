// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { expect } from "@playwright/test"
import { journey } from "./person.ts"

export default journey({
  id: "notifications-and-webhooks",
  title: "Turn notifications on for this browser, and off again",
  covers: ["notifications-and-webhooks"],
  async walk(me) {
    // The browser maker's push service is on the internet, which this check does not have, and a browser without a
    // window refuses notifications by itself. So the browser's own part is answered here: the person says yes when it
    // asks. Everything the app does with the answer is the app's. A message that arrives is not checked.
    const stand = { auth: "c2NlbmUtYXV0aC1zZWNyZXQ", p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM" }
    await me.context.addInitScript(keys => {
      const endpoint = "https://push.example.test/this-browser"
      const make = () => ({
        endpoint,
        toJSON: () => ({ endpoint, expirationTime: null, keys }),
        unsubscribe: async () => (localStorage.removeItem("made-up-push"), true),
      })
      Object.defineProperty(Notification, "permission", { get: () => localStorage.getItem("made-up-permission") ?? "default" })
      Notification.requestPermission = async () => (localStorage.setItem("made-up-permission", "granted"), "granted")
      Object.assign(PushManager.prototype, {
        getSubscription: async () => (localStorage.getItem("made-up-push") ? make() : null),
        subscribe: async () => (localStorage.setItem("made-up-push", "on"), make()),
      })
    }, stand)
    await me.claim("on", "After I turn notifications on, they are on for this browser", async () => {
      await me.open("/notifications")
      await me.press("Turn on notifications")
      await me.sees("On for this browser.")
    })
    await me.claim("still-on", "They are still on when I come back", async () => {
      await me.comeBack("/notifications")
      await me.sees("On for this browser.")
    })
    await me.claim("test-sent", "Send a test asks DataConnect to send one and the page reports whether it was sent, not whether it arrived", async () => {
      const target = new URL("/_ref/web-push/test", me.page.url()).href
      const reply = me.page.waitForResponse(response => response.url() === target && response.request().method() === "POST")
      await me.press("Send a test")
      const response = await reply
      const body = await response.json().catch(() => null) as { unavailable?: boolean; sent?: number } | null
      const sent = response.ok() && body !== null && !body.unavailable && (body.sent ?? 0) > 0
      // The interim "sending" state also uses the negative sentence. Wait until the button is ready again.
      await expect(me.main.getByRole("button", { name: "Send a test", exact: true })).toBeEnabled()
      await me.sees(sent ? "Test sent. Check your notifications." : "The test could not be sent. Try again.")
    })
    await me.claim("off", "After I turn them off, they stay off", async () => {
      await me.press("Turn off", { in: me.main })
      const sure = me.page.getByRole("alertdialog")
      if (await sure.isVisible()) await me.press(/Turn off/, { in: sure })
      await me.page.getByRole("button", { exact: true, name: "Turn on notifications" }).waitFor()
      await me.comeBack("/notifications")
      await me.page.getByRole("button", { exact: true, name: "Turn on notifications" }).waitFor()
      await me.doesNotSee("On for this browser.")
    })
  },
})
