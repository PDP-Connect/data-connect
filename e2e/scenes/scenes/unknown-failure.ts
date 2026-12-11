// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A scheduled source whose checks fail for a reason the connector does not name.
 * One failed check keeps it out of Needs you and offers a quiet Try again; the third
 * consecutive failed check, after an earlier successful sync, names the last sync and
 * counts it in Needs you. Each check is a real scheduler run (`via: "schedule"`).
 */

import { defineScene } from "../scene-types.ts"
import { failedDone, steam, steamProfile, steamRun } from "./kit.ts"

// No classifier rule matches this code or message, so the console takes the unknown-stop path.
const unknownFailure = failedDone("unexpected_error", "Steam stopped without saying why", 1, false)
const scheduledFailure = { run: "a", script: { messages: [steamProfile, unknownFailure] }, via: "schedule" } as const

export const unknownFailureScenes = [
  defineScene({
    id: "unknown-first-scheduled",
    title: "Steam: one unknown scheduled failure, the next check is set; not in Needs you",
    steps: [steam("a", steamRun(2)), scheduledFailure, { skipSetup: true }],
    pages: [
      { expect: "Today", name: "home", path: "/" },
      { expect: "DataConnect will try again at the next check.", name: "sources", path: "/sources" },
    ],
  }),
  defineScene({
    id: "unknown-third-scheduled",
    title: "Steam: three unknown scheduled failures after a sync; counted in Needs you",
    steps: [steam("a", steamRun(2)), scheduledFailure, scheduledFailure, scheduledFailure, { skipSetup: true }],
    pages: [
      { expect: "Today", name: "home", path: "/" },
      { expect: "has not synced since", name: "sources", path: "/sources" },
    ],
  }),
] as const
