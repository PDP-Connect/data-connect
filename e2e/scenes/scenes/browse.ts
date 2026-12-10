// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The pages an owner reaches from the navigation to look at their data: records, search, a record, a sync, an app. */

import { defineScene } from "../scene-types.ts"
import { STEAM_ID, hold, steam, steamRun } from "./kit.ts"

const game1 = encodeURIComponent(`${STEAM_ID}:1`)

export const browseScenes = [
  defineScene({
    id: "records-browse",
    journey: "browse",
    pages: [
      { expect: "Portal 1", name: "stream-records", path: "/data-sources/{conn:a}/owned_games" },
      { expect: "Portal 1", name: "one-record", path: `/data-sources/{conn:a}/owned_games/${game1}` },
      { expect: "Portal", name: "search", path: "/search?q=Portal" },
      { expect: "Portal 2", name: "explore", path: "/explore" },
      { expect: "Steam", name: "schedules", path: "/schedules" },
      { expect: "No app has read your data yet", name: "audit", path: "/activity" },
    ],
    step: 1,
    steps: [steam("a", steamRun(2))],
    title: "Browse: a source's records, one record, search, explore, schedules and audit",
  }),
  defineScene({
    id: "sync-detail-succeeded",
    journey: "browse",
    pages: [{ expect: "Steam", name: "sync", path: "/sync-history/{run:a}" }],
    step: 2,
    steps: [steam("a", steamRun(2))],
    title: "Sync run detail: a sync that finished",
  }),
  defineScene({
    id: "sync-detail-failed",
    journey: "browse",
    pages: [{ expect: "Steam", name: "sync", path: "/sync-history/{run:a}" }],
    step: 3,
    steps: [steam("a", steamRun(2, [], "failed"))],
    title: "Sync run detail: a sync that failed",
  }),
  defineScene({
    id: "sync-detail-running",
    journey: "browse",
    pages: [{ expect: "Steam", name: "sync", path: "/sync-history/{run:a}" }],
    step: 4,
    steps: [steam("a", steamRun(2, [hold]))],
    title: "Sync run detail: a sync still going",
  }),
  defineScene({
    id: "app-access-detail",
    journey: "apps",
    pages: [{ expect: "Scene Assistant", name: "app", path: "/apps/{grant:g}" }],
    step: 5,
    steps: [steam("a", steamRun(2)), { grant: { as: "g", client: "Scene Assistant", source: "steam", streams: ["owned_games", "profile"] } }],
    title: "An app's access page: what it can read",
  }),
  defineScene({
    id: "app-remove-confirm",
    journey: "apps",
    // The scene's app has a return address, so its page removes its access as a whole (an app that signs in from
    // this computer removes one connection at a time, from each connection's menu).
    pages: [{
<<<<<<< HEAD
      actions: [
        { exact: false, name: "More actions for Allowed", role: "button" },
        { exact: false, name: "Remove Allowed", role: "menuitem" },
      ],
=======
      actions: [{ exact: true, name: "Remove access", role: "button" }],
>>>>>>> origin/integration
      expect: "will no longer be able to read your data",
      name: "app-remove",
      path: "/apps/{grant:g}",
    }],
    step: 6,
    steps: [steam("a", steamRun(2)), { grant: { as: "g", client: "Scene Assistant", source: "steam", streams: ["owned_games", "profile"], returnTarget: "web" } }],
    title: "An app's page: the question after pressing Remove access",
  }),
] as const
