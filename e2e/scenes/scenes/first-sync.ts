// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The page after a first sync ends: one scene per FirstSyncOutcome member. */

import { defineScene, done, record } from "../scene-types.ts"
import { failedDone, firstSync, hold, skip, steam, steamProfile, steamRun, venmo, venmoSecurityCheck } from "./kit.ts"

const venmoPartial = {
  messages: [
    venmoSecurityCheck,
    record("profile", "u_scene_owner", { display_name: "Sam Rivera", id: "u_scene_owner", username: "sam-rivera" }),
    record("friends", "u_scene_f1", { display_name: "Alex Chen", id: "u_scene_f1", username: "alex-chen" }),
    record("friends", "u_scene_f2", { display_name: "Jo Park", id: "u_scene_f2", username: "jo-park" }),
    skip("transactions", "session_expired", "Venmo ended the session (session_expired) before transactions were read"),
    done(3),
  ],
}

const venmoFailedMidway = {
  messages: [
    venmoSecurityCheck,
    record("profile", "u_scene_owner", { display_name: "Sam Rivera", id: "u_scene_owner", username: "sam-rivera" }),
    record("friends", "u_scene_f1", { display_name: "Alex Chen", id: "u_scene_f1", username: "alex-chen" }),
    failedDone("venmo_session_failed", "Venmo ended the session while transactions were being read", 2, true),
  ],
}

/**
 * A deployed image carries no connector manifests next to the console. The server still
 * names every connection; the page must use that name and mark.
 */
export const manifestWithoutDisplay = defineScene({
  id: "manifest-not-installed-venmo",
  image: "deployed",
  journey: "source-status",
  pages: [
    { expect: "Venmo", name: "sources", path: "/sources" },
    { expect: "Venmo", name: "source", path: "/sources/{conn:a}" },
    { expect: "Venmo", name: "first-sync", path: "/connect/status/{conn:a}" },
  ],
  steps: [venmo("a", venmoPartial)],
  title: "Venmo: the console has no local connector manifests (as on a deployed image)",
})

export const firstSyncScenes = [
  firstSync("first-sync-worked", "Steam: first sync worked", [steam("a", steamRun(3))], "is connected.", 1),
  firstSync(
    "first-sync-partial-after-security-check",
    "Venmo: first sync partly failed after a security check",
    [venmo("a", venmoPartial)],
    "Not copied.",
    2
  ),
  firstSync("first-sync-empty", "Steam: first sync found nothing", [steam("a", { messages: [done(0)] })], "nothing came back", 3),
  firstSync("first-sync-running", "Steam: first sync still copying", [steam("a", { messages: [steamProfile, hold] })], "Copying", 4),
  firstSync(
    "first-sync-needs-you",
    "Venmo: sign-in details not saved yet",
    [{ as: "a", draft: "venmo" }],
    "needs you to finish signing in",
    5
  ),
  firstSync(
    "first-sync-failed",
    "Steam: first sync failed",
    [steam("a", { messages: [failedDone("auth_failed", "Steam rejected the key")] })],
    "didn't connect",
    6
  ),
  firstSync("first-sync-paused", "Steam: paused after the first sync", [steam("a", steamRun(2)), { on: "a", owner: "pause" }], "is paused", 7),
  firstSync("first-sync-revoked", "Steam: disconnected after the first sync", [steam("a", steamRun(2)), { on: "a", owner: "revoke" }], "was disconnected", 8),
  // The owner's K4 state: records were staged, then the connector failed with its own code, so the
  // staged streams were never committed. What does the owner page say about that?
  firstSync("first-sync-failed-after-records", "Venmo: first sync failed after some records were copied", [venmo("a", venmoFailedMidway)], "Venmo", 9),
]
