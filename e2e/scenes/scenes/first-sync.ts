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
    { expect: "Venmo", name: "sources", path: "/data-sources" },
    { expect: "Venmo", name: "source", path: "/data-sources/{conn:a}" },
    { expect: "Venmo", name: "first-sync", path: "/connect/status/{conn:a}" },
  ],
  steps: [venmo("a", venmoPartial)],
  title: "Venmo: the console has no local connector manifests (as on a deployed image)",
})

const stravaExport = {
  mimeType: "text/csv",
  name: "activities.csv",
  text: [
    "Activity ID,Activity Date,Activity Name,Activity Type,Activity Description,Elapsed Time,Distance,Moving Time,Elevation Gain,Elapsed Time,Distance",
    '1001,"Nov 24, 2026, 8:00:00 AM",Lighthouse Loop,Ride,Practice activity,3600,24.80,3180,135,3600,24800',
  ].join("\n"),
}

export const firstSyncScenes = [
  firstSync("first-sync-worked", "Steam: first sync worked", [steam("a", steamRun(3))], "Steam records were copied.", 1),
  firstSync(
    "first-sync-partial-after-security-check",
    "Venmo: first sync partly failed after a security check",
    [venmo("a", venmoPartial)],
    "Some Venmo records were copied.",
    2
  ),
  firstSync("first-sync-empty", "Steam: the first sync verified an empty account", [
    steam("a", { messages: [done(0)] }),
    {
      store: "Verified collection facts",
      why: "The scripted Steam run sends no coverage counts. Use a completed checkpoint and zero considered records to exercise the real server's verified-empty projection.",
      sql: [`UPDATE run_history SET facts_json = json_set(facts_json, '$.collection_facts.streams', json('[{"stream":"profile","collected":0,"considered":0,"covered":0,"checkpoint":"committed","pending_detail_gaps":0,"skipped":null}]')) WHERE connector_instance_id = '{conn:a}' AND run_id = '{run:a}'`],
    },
  ], "Nothing was copied from Steam.", 3),
  firstSync("first-sync-empty-file", "Strava: no records were found in the uploaded file", [
    {
      form: {
        as: "a",
        button: "Import",
        connector: "strava",
        file: stravaExport,
        fill: {},
        first: { messages: [skip("activities", "strava_export_not_recognised", "No export found"), done(0)] },
        path: "/connect/manual-upload/strava",
      },
    },
  ], "No records were found in this file.", 3),
  firstSync("first-sync-worked-file", "Strava: the import receipt explains how to add records from another export", [
    {
      form: {
        as: "a",
        button: "Import",
        connector: "strava",
        file: stravaExport,
        fill: {},
        first: { messages: [
          record("activities", "1001", {
            id: "1001", activity_type: "Ride", start_date: "2026-11-24",
            start_time: "2026-11-24T08:00:00", start_time_basis: "unknown",
            freshness: "snapshot", distance_m: 24800,
          }),
          done(1),
        ] },
        path: "/connect/manual-upload/strava",
      },
    },
  ], "Older and newer exports both work.", 3),
  firstSync("first-sync-unverified", "Steam: the run reported zero without proving the account is empty", [steam("a", { messages: [done(0)] })], "No Steam records were confirmed.", 3),
  defineScene({
    id: "first-sync-result-read-failed",
    journey: "first-sync",
    pages: [{ expect: "We couldn’t show the Steam result just now.", failRead: "^/_ref/runs/[^/]+$", path: "/connect/status/{conn:a}" }],
    steps: [steam("a", steamRun(3))],
    title: "Steam: the sync result read failed after records were copied",
  }),
  firstSync("first-sync-queued", "Steam: waiting for the first sync to start", [
    steam("a", { messages: [done(0)] }),
    {
      store: "Credential saved before the run starts",
      why: "The credential route usually admits the run before returning. Removing the finished zero-record run recreates the brief wait after saving a key.",
      sql: ["DELETE FROM run_history WHERE connector_instance_id = '{conn:a}' AND run_id = '{run:a}'"],
    },
  ], "Getting ready to sync Steam.", 4),
  firstSync("first-sync-running", "Steam: first sync still running", [steam("a", { messages: [steamProfile, hold] })], "Syncing Steam.", 4),
  firstSync(
    "first-sync-needs-you",
    "Venmo: sign-in details not saved yet",
    [{ as: "a", draft: "venmo" }],
    "Enter your Venmo sign-in details",
    5
  ),
  firstSync(
    "first-sync-failed",
    "Steam: first sync failed",
    [steam("a", { messages: [failedDone("auth_failed", "Steam rejected the key")] })],
    "Nothing was copied from Steam.",
    6
  ),
  firstSync("first-sync-stopped", "Steam: the owner stopped the sync", [
    steam("a", { messages: [steamProfile, hold] }),
    { cancelRun: "a" },
  ], "You stopped syncing Steam.", 7),
  firstSync("first-sync-paused", "Steam: paused after the first sync", [steam("a", steamRun(2)), { on: "a", owner: "pause" }], "is paused", 7),
  firstSync("first-sync-revoked", "Steam: disconnected after the first sync", [steam("a", steamRun(2)), { on: "a", owner: "revoke" }], "was disconnected", 8),
  // The owner's K4 state: records were staged, then the connector failed with its own code, so the
  // staged streams were never committed. What does the owner page say about that?
  firstSync("first-sync-failed-after-records", "Venmo: first sync failed after some records were copied", [venmo("a", venmoFailedMidway)], "Some Venmo records were copied.", 9),
]
