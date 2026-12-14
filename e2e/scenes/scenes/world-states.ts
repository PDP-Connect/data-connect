// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Scenes made by the world's dials and real catalogue: states the owner met in Settings that the
 * old fixtures could not reach (K14-K18 in the answer key) and the states they belong to. Data is
 * invented; each page's `expect` is what the page says today, faults included (FOUND.md).
 */

import { defineScene, missingBackgroundReachability, done, record, type SceneStep } from "../scene-types.ts"
import { steam, steamRun } from "./kit.ts"

const twoUpdates = (ouraVersion: string): SceneStep[] => [
  { catalog: [
    { available: "0.1.26", connector: "steam", installed: "0.1.25" },
    { available: ouraVersion, connector: "oura", installed: "0.1.29" },
  ] },
  steam("a", steamRun(2)),
  steam("b", steamRun(2), undefined, "76561190000000002"),
  { as: "o", connect: "oura", first: "auto" },
]

export const worldStateScenes = [
  defineScene({
    id: "packages-batch",
    journey: "data-source-updates",
    pages: [{ expect: "Update all", name: "packages", path: "/settings/data-source-updates" }],
    steps: twoUpdates("0.1.30"),
    title: "Two services have updates and one serves two accounts",
  }),
  defineScene({
    id: "packages-batch-partial",
    journey: "data-source-updates",
    dials: { catalogue: "one-install-fails" },
    pages: [{ also: ["Couldn’t update Oura."], expect: "1 updated. 1 couldn’t update.", name: "packages", path: "/settings/data-source-updates", press: "Update all" }],
    steps: twoUpdates("0.1.30-offline"),
    title: "Steam updated and Oura can retry",
  }),
  defineScene({
    id: "packages-install-verification",
    journey: "data-source-updates",
    // The server refuses a sync while the installed files do not verify, so the data source's page offers no
    // Sync now to press; its main body says the files could not be checked and offers the reinstall button.
    pages: [{
      absent: ["Synced just now."],
      also: ["Reinstall", "Last synced"],
      expect: "DataConnect couldn’t check Steam’s files, so it can’t sync. Install it again.",
      name: "source",
      path: "/data-sources/{conn:a}",
    }],
    steps: [
      { catalog: [{ available: "0.1.25", connector: "steam", installed: "0.1.25" }] },
      steam("a", steamRun(2)),
      { damageInstalledFiles: { connector: "steam", version: "0.1.25" } },
    ],
    title: "Steam needs reinstalling after its installed file changes",
  }),
  defineScene({
    id: "server-added-source-about",
    title: "A member sees who added their data source’s kind in About",
    steps: [
      { adminDisplayName: "Practice Admin", adminSignInName: "practice-admin" },
      { invite: { as: "member", name: "Practice Member" } },
      { accept: { invite: "member", password: "silver-orchard-example-2026", signInName: "practice-member" } },
      { actAs: "member" },
      steam("a", steamRun(2)),
      {
        store: "server-added definition",
        why: "This member can sync a data source whose definition an admin added earlier.",
        sql: ["INSERT OR REPLACE INTO connector_definition_origins (connector_id, origin) SELECT connector_id, 'added_on_server' FROM connector_instances WHERE connector_instance_id = '{conn:a}'"],
      },
    ],
    pages: [{
      also: [{ in: "About", text: "An admin added this kind of data source to this server. It is not from DataConnect’s own list." }],
      expect: "Synced",
      name: "source",
      path: "/data-sources/{conn:a}",
      signedInAs: "member",
    }],
  }),
  defineScene({
    id: "packages-mixed",
    journey: "data-source-updates",
    pages: [{ expect: "Data source updates", name: "packages", path: "/settings/data-source-updates" }],
    steps: [
      { catalog: [{ available: "0.1.26", connector: "steam", installed: "0.1.25" }, { available: "0.1.29", connector: "oura", installed: "0.1.29" }, { available: "0.7.7", connector: "github", installed: "0.7.7" }] },
      steam("a", steamRun(2)),
      { as: "o", connect: "oura", first: "auto" },
    ],
    title: "Data source updates: Steam behind (Update), Oura up to date with a source (nothing), GitHub unused (Uninstall)",
  }),
  defineScene({
    dials: { catalogue: "down" },
    id: "packages-catalogue-down",
    journey: "data-source-updates",
    pages: [{ expect: "DataConnect couldn’t reach the update catalog.", name: "packages", path: "/settings/data-source-updates" }],
    steps: [
      { catalog: [{ available: "0.1.26", connector: "steam", installed: "0.1.25" }] },
      steam("a", steamRun(2)),
      // Let the five-minute in-memory catalog expire before turning the registry off.
      { clock: "+6m" },
    ],
    title: "Data source updates: the registry cannot be reached; the kept list still offers Update",
  }),
  defineScene({
    id: "deployment-search-stale",
    pages: [{ expect: "Search is catching up on new records.", name: "server", path: "/server-checks" }],
    // A GitHub bio leaves a record for the index to catch up on when the model is unavailable.
    steps: [
      { as: "g", connect: "github", first: { messages: [record("user", "u1", { bio: "Bakes bread on weekends and writes about it.", id: "u1", login: "sam-bakes" }), done(1)] } },
      { dial: "search=model-missing" },
    ],
    title: "Server checks: search is catching up and the model is unavailable",
  }),
  defineScene({
    dials: { password: "desktop" },
    id: "settings-password-desktop",
    pages: [
      { expect: "No password yet", expectedConsole: [missingBackgroundReachability], name: "settings", path: "/settings" },
      { expect: "Choose one in the DataConnect app on the computer that runs it", name: "sign-in", path: "/settings/password-and-sign-in" },
    ],
    steps: [],
    title: "Settings: the desktop app keeps the password (opened from another device)",
  }),
  defineScene({
    id: "sign-in-apps-none-listed",
    pages: [{ expect: "No data source needs shared sign-in details right now.", name: "sign-in-apps", path: "/server-checks/sign-in-apps-for-data-sources" }],
    steps: [{ catalog: [{ available: "0.1.25", connector: "google_maps_data_portability", installed: "0.1.25" }] }, { as: "m", connect: "google_maps_data_portability", first: "auto" }],
    title: "Sign-in apps: a Google Maps source needs a shared sign-in app, yet the page lists none (F3)",
  }),
  defineScene({
    id: "sign-in-apps-google",
    pages: [
      // F2 (fixed): a listed group draws its form; it used to throw and show the Server checks error.
      { expect: "These details let data sources start a sign-in with their provider.", name: "sign-in-apps", path: "/server-checks/sign-in-apps-for-data-sources" },
      // F4: saved shared sign-in details do not unblock the provider's setup.
      { expect: "Google Calendar", name: "add-google", path: "/data-sources/add/google-calendar" },
    ],
    steps: [
      { catalog: [{ available: "0.1.25", connector: "google_calendar", installed: "0.1.25" }] },
      { providerApp: { group: "shared-google-oauth-app", values: { client_id: "scene-client.apps.example.com", client_secret: "scene-client-secret" } } },
    ],
    title: "Sign-in apps: Google's shared sign-in app is configured (F2, F4)",
  }),
]
