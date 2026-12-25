// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { done } from "../scenes/scene-types.ts"
import { venmo, venmoSecurityCheck } from "../scenes/scenes/kit.ts"
import { payment } from "./made-up.ts"
import { journey, SYNC_MS } from "./person.ts"

const CODE = "480213"


export default journey({
  id: "live-browser",
  title: "Type the security code a data source asks for, so its sync can finish",
  covers: ["live-browser"],
  prepare: word => [
    venmo("venmo", {
      accepts: { req_security_check: CODE },
      answers: { req_security_check: "leave" },
      messages: [venmoSecurityCheck, payment("pay_1", word("Picnic baskets")), done(1)],
    }),
  ],
  async walk(me, world) {
    await me.claim("asked", "Home says that Venmo needs a code from me", async () => {
      await me.open("/")
      await me.sees("Needs you")
      await me.sees("Venmo")
    })
    await me.claim("accepted", "After I type the code, the sync finishes", async () => {
      await me.open(`/sync-history/${encodeURIComponent(world.seeded.runs.venmo!)}`)
      await me.sees("Enter the code Venmo sent to your phone")
      await me.type(/^Code/, CODE)
      await me.press("Submit code")
      await me.sees(/finished/i, { within: SYNC_MS })
    })
    await me.claim("copied", "The payment is there when I come back, and nothing asks me for a code", async () => {
      await me.comeBack("/")
      await me.sees(world.word("Picnic baskets"))
      await me.doesNotSee("Enter the code")
    })
  },
})
