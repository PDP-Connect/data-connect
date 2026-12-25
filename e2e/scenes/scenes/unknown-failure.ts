// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A scheduled source whose checks fail with a reason the connector gives and DataConnect has no words for.
 * A reason the connector reported itself is not retried by the scheduler, so the row says the last sync stopped
 * and promises no retry, after one failed check and after three. Each check is a real scheduler run (`via: "schedule"`).
 */

import { defineScene } from "../scene-types.ts"
import { failedDone, steam, steamProfile, steamRun } from "./kit.ts"

// No classifier rule matches this code or message, so the console words it as a reason it does not recognise.
const unknownFailure = failedDone("unexpected_error", "Steam stopped without saying why", 1, false)
const scheduledFailure = { run: "a", script: { messages: [steamProfile, unknownFailure] }, via: "schedule" } as const

export const unknownFailureScenes = [
  defineScene({
    id: "unknown-first-scheduled",
    title: "Steam: one scheduled failure whose reason DataConnect does not recognise; no retry is promised; not in Needs you",
    steps: [steam("a", steamRun(2)), scheduledFailure],
    pages: [
      { expect: "New in your data", heading: "Home", name: "home", path: "/" },
      { expect: "The last sync stopped. DataConnect couldn’t tell why.", name: "sources", path: "/data-sources" },
    ],
  }),
  defineScene({
    id: "unknown-third-scheduled",
    title: "Steam: three scheduled failures whose reason DataConnect does not recognise; the same words, no retry promised",
    steps: [steam("a", steamRun(2)), scheduledFailure, scheduledFailure, scheduledFailure],
    pages: [
      { expect: "New in your data", heading: "Home", name: "home", path: "/" },
      { expect: "The last sync stopped. DataConnect couldn’t tell why.", name: "sources", path: "/data-sources" },
    ],
  }),
] as const
