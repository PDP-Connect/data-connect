// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { expect } from "@playwright/test"
import { games, sourcePage, steamWith } from "./made-up.ts"
import { journey, SYNC_MS } from "./person.ts"

export default journey({
  id: "source-run-actions",
  title: "Sync now, and get what is new",
  covers: ["source-run-actions"],
  prepare: word => [steamWith([word("Lantern Cove")])],
  async walk(me, world) {
    await world.nextSync("steam", games([world.word("Marble Harbor")], 2))
    await me.claim("started", "Sync now says that the sync started", async () => {
      await me.open(sourcePage(world, "steam"))
      await me.sees(world.word("Lantern Cove"))
      await me.doesNotSee(world.word("Marble Harbor"))
      await me.press("Sync now for Steam")
      await me.sees("Sync started.", { in: me.page.locator("body") })
    })
    await me.claim("arrived", "The new game arrives, and is there when I come back", async () => {
      await me.sees(world.word("Marble Harbor"), { within: SYNC_MS })
      await me.comeBack()
      await me.sees(world.word("Marble Harbor"))
    })
    await me.claim("stopped", "Stop, then Stop again, ends a running sync and it is still stopped when I come back", async () => {
      const next = games([world.word("Silver Bay")], 3)
      await world.nextSync("steam", { messages: [...next.messages.slice(0, -1), { type: "_hold" }] })
      await me.press("Sync now for Steam")
      await me.sees("Sync started.", { in: me.page.locator("body") })
      // This is only the made-up connector's readiness barrier, not evidence of the UI result.
      // Do not write its release file: the test must stop the sync, never finish it naturally.
      await expect.poll(() => readFile(join(world.dataDir, "scene-queue", "steam", "held"), "utf8").catch(() => ""), { timeout: SYNC_MS }).not.toBe("")
      await me.open("/sync-history")
      await me.press(/Steam.*Syncing now/, { role: "link" })
      await me.press("Stop")
      const question = me.page.getByRole("alertdialog", { name: "Stop syncing Steam?" })
      await me.press("Stop", { in: question })
      const stopped = /You (?:started this sync and stopped it|stopped it) before it finished\./
      await me.sees(stopped, { within: SYNC_MS })
      await me.doesNotSee(/\bSyncing\b/)
      await me.comeBack()
      await me.sees(stopped)
      await me.doesNotSee(/\bSyncing\b/)
    })
  },
})
