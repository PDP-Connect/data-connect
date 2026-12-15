// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One source in a known status: the Data sources list row and the source's
 * own page (SourceStatusRow). The id names the row the console really
 * computes for it (checked on every shoot by the state oracle).
 */

import { defineScene, done, record } from "../scene-types.ts"
import { failedDone, hold, skip, sourceRow, STEAM_ID, steam, steamGame, steamProfile, steamRun, venmo, venmoSecurityCheck } from "./kit.ts"
import { LAST_SYNCED_LABEL } from "../../../apps/console/src/app/(console)/sources/sources-copy.ts"

const ok = steam("a", steamRun(2))
const fixtureFriendKey = "76561190000000002"
const fixtureFriend = record("friends", fixtureFriendKey, {
  friend_since: 1761955200,
  id: fixtureFriendKey,
  owner_steamid: STEAM_ID,
  relationship: "friend",
  steamid: fixtureFriendKey,
})
const rateLimitedFriends = skip("friends", "rate_limited", "Steam asked to slow down (rate_limited)")

export const sourceRowScenes = [
  sourceRow("row-3-disconnected", "Steam: disconnected", [ok, { on: "a", owner: "revoke" }], "Disconnected", "Steam"),
  sourceRow("row-4-not-installed", "Steam: its program is not installed any more", [ok, { uninstall: "a" }], "Reinstall"),
  sourceRow("row-6-first-sync-zero", "Steam: first sync found no records", [steam("a", { messages: [done(0)] })], "couldn’t confirm that any Steam records were saved", "Steam"),
  sourceRow(
    "row-8-waiting-for-code",
    "Venmo: first sync waits for a security code",
    [venmo("a", { answers: { req_security_check: "leave" }, messages: [venmoSecurityCheck, done(0)] })],
    "Venmo is waiting for a security code",
    "Venmo",
    [{ expect: "Venmo", name: "sync", path: "/sync-history/{run:a}" }],
    ["Copy everything again"]
  ),
  sourceRow("row-9-setup-in-progress", "Venmo: setup started, sign-in not saved", [{ as: "a", draft: "venmo" }], "Setup unfinished", "Venmo"),
  sourceRow("row-10-paused", "Steam: paused", [ok, { on: "a", owner: "pause" }], "Paused"),
  sourceRow(
    "row-11-syncing",
    "Steam: a retry is running after a failed sync",
    [ok,
      { run: "a", script: { messages: [failedDone("upstream_unavailable", "Steam answered 503")] }, via: "owner" },
      { run: "a", script: { messages: [steamProfile, hold] }, via: "owner" }],
    "Syncing now",
    "Syncing now"
  ),
  sourceRow(
    "row-13-count-mismatch",
    "Steam: the program reported more records than it sent",
    [ok, { run: "a", script: { messages: [steamProfile, steamGame(1), done(5)] }, via: "owner" }],
    "The last sync stopped. DataConnect couldn’t tell why.",
    "Steam"
  ),
  sourceRow(
    "row-16-first-sync-503",
    "Steam: first sync failed because Steam answered 503",
    [steam("a", { messages: [failedDone("upstream_unavailable", "Steam answered 503", 0, true)] })],
    "Steam was not available",
    "Steam",
    [],
    ["Copy everything again"]
  ),
  sourceRow(
    "row-12-scheduled-503",
    "Steam: three scheduled syncs failed and DataConnect will try again",
    [
      ok,
      ...Array.from({ length: 3 }, () => ({
        run: "a",
        script: { messages: [failedDone("upstream_unavailable", "Steam answered 503", 0, true)] },
        via: "schedule" as const,
      })),
    ],
    "DataConnect will try again on its own",
    "Steam"
  ),
  sourceRow(
    "row-16-key-rejected",
    "Steam: the saved key stopped working",
    [ok, { run: "a", script: { messages: [failedDone("invalid_credentials", "Steam rejected the key")] }, via: "owner" }],
    "Steam no longer accepts the saved key",
    "Steam"
  ),
  sourceRow(
    "row-16-some-did-not-come",
    "Steam: friends did not come at the last sync (rate limited)",
    [
      steam("a", { messages: [steamProfile, steamGame(1), steamGame(2), fixtureFriend, done(4)] }),
      // A genuine saved row and owner deletion prove this kind was measured and is now empty.
      { deleteSceneRecord: { on: "a", stream: "friends", key: fixtureFriendKey } },
      { run: "a", script: steamRun(2, [rateLimitedFriends]), via: "owner" },
      { expectSceneGapAtZero: { on: "a", stream: "friends", reason: "rate_limited" } },
    ],
    "Not copied",
    "Steam"
  ),
  sourceRow("row-17-idle-ten-days", "Steam: last synced ten days ago (the server schedules it, so the refresh is due)", [ok, { clock: "+10d" }], LAST_SYNCED_LABEL, "Steam"),
  defineScene({
    id: "row-21-not-compared",
    journey: "source-status",
    title: "Steam: synced, not compared yet",
    steps: [ok],
    pages: [
      { expect: "just now", heardOnce: ["time: Last synced just now"], name: "sources", path: "/data-sources" },
      { expect: "Steam", name: "source", path: "/data-sources/{conn:a}" },
    ],
  }),
]
