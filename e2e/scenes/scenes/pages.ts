// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The pages an owner meets most, in the states the scene server can honestly be put in. */

import { gettingReadyCopy, installFailureCopy } from "../../../apps/console/src/app/(console)/sources/add/connect-copy.ts"
import { defineScene, done, type SceneMessage, type SceneStep } from "../scene-types.ts"
import { failedDone, steam, steamRun, venmo, venmoSecurityCheck } from "./kit.ts"

const auto = (key: string, as: string): SceneStep => ({ as, connect: key, first: "auto" })

const showEarlySources = { enableEarlyFeature: "Data sources still in development" } as const
const showDeviceSources = { enableEarlyFeature: "Data sources that copy from your own devices" } as const

const homeReadyRows = [
  { in: "Data sources", text: "Steam" },
  { in: "Apps that can read your data", text: "Scene Assistant" },
] as const
const homeFalseEmpty = ["Set up DataConnect", "No data sources yet", "No app can read your data yet."] as const

export const pageScenes = [
  defineScene({
    id: "home-nothing-connected",
    journey: "home",
    pages: [{ expect: "Set up DataConnect", path: "/" }, { absent: ["Claude Code"], expect: "Add a data source", path: "/data-sources/add" }],
    step: 1,
    steps: [],
    title: "Home: nothing connected",
  }),
  defineScene({
    id: "home-one-healthy",
    journey: "home",
    pages: [
      { also: homeReadyRows, expect: "Steam", heading: "Home", path: "/" },
      { absent: homeFalseEmpty, also: homeReadyRows, expect: "Scene Assistant", heading: "Home", holdHomeSummary: "release", name: "home-summary-released", path: "/" },
      { absent: homeFalseEmpty, also: homeReadyRows, expect: "Couldn’t update this page.", heading: "Home", holdHomeSummary: "reject", name: "home-summary-rejected", path: "/" },
    ],
    step: 2,
    steps: [
      { clock: "-2d" },
      steam("a", steamRun(2)),
      { grant: { as: "g", client: "Scene Assistant", source: "steam", streams: ["owned_games"] } },
      {
        store: "earlier record timestamps",
        why: "The record store timestamps samples with SQLite's real clock. This source synced two days ago.",
        sql: ["UPDATE records SET emitted_at = (SELECT started_at FROM run_history WHERE run_id = '{run:a}')"],
      },
      { clock: "+2d" },
    ],
    title: "Home: one source, healthy",
  }),
  defineScene({
    id: "home-one-source-no-apps",
    journey: "home",
    // One source and no app: Home is its usual page, and the Apps section offers to connect one. The only key is the one of
    // DataConnect's own pages, which are no app, so the section says that no app can read the data.
    pages: [
      { absent: ["Set up DataConnect", "has full access"], also: [{ in: "Apps that can read your data", text: "Connect an app" }], expect: "No app can read your data yet.", heading: "Home", path: "/" },
      {
        absent: ["Set up DataConnect", "No app can read your data yet.", "No data sources yet", "Your newest records will appear here."],
        also: ["Reload"],
        beforeRecovery: "Checking today’s overview…",
        captureFault: "loading-after-deadline",
        delayRead: "^/_ref/(?:approvals|connectors)(?:\\?|$)",
        expect: "This page didn’t finish loading.",
        heading: "Home",
        name: "home-heading-first",
        path: "/",
      },
    ],
    steps: [steam("a", steamRun(2))],
    title: "Home: one healthy source and no app can read it yet",
  }),
  defineScene({
    id: "home-one-needs-attention",
    journey: "home",
    pages: [{ expect: "Needs you", path: "/" }],
    step: 3,
    steps: [
      steam("a", steamRun(2)),
      { grant: { as: "g", client: "Scene Assistant", source: "steam", streams: ["owned_games"] } },
      venmo("b", { answers: { req_security_check: "leave" }, messages: [venmoSecurityCheck, done(0)] }),
    ],
    title: "Home: one healthy source, one waiting for a security code",
  }),
  defineScene({
    id: "home-notifications-offer",
    pages: [{
      absent: ["Want a message on this device", "Turn on notifications"],
      expect: "Venmo is waiting for a security code.",
      failRead: "^/_ref/web-push/config$",
      heading: "Home",
      name: "notifications-unavailable",
      path: "/",
    }, {
      // Chrome can show the offer. Chrome Headless Shell denies notifications.
      also: ["Needs you", "3 new records today."],
      expect: "Venmo is waiting for a security code.",
      heading: "Home",
      path: "/",
    }],
    steps: [
      steam("a", steamRun(2)),
      { grant: { as: "g", client: "Scene Assistant", source: "steam", streams: ["owned_games"] } },
      venmo("b", { answers: { req_security_check: "leave" }, messages: [venmoSecurityCheck, done(0)] }),
    ],
    title: "Home: a source waiting, with the offer to turn on notifications",
  }),
  defineScene({
    id: "home-source-failed",
    journey: "home",
    pages: [{ absent: ["Set up DataConnect", "1 data source"], expect: "Needs you", heading: "Home", path: "/" }],
    step: 4,
    steps: [steam("a", { messages: [failedDone("upstream_unavailable", "Steam answered 503", 0, true)] })],
    title: "Home: a first sync failed because Steam was not available",
  }),
  defineScene({
    id: "home-source-check-failed",
    title: "Home: an app request is visible while the data source check fails",
    steps: [
      steam("a", steamRun(2)),
      { request: { as: "r", client: "Field Journal Assistant", source: "steam", streams: ["owned_games"] } },
    ],
    pages: [{
      expect: "Couldn’t check your data sources.",
      failRead: "^/_ref/connectors[?].*sources_visibility=1",
      name: "home",
      path: "/",
    }],
  }),
  defineScene({
    id: "home-many-sources",
    journey: "home",
    pages: [{ absent: ["Set up DataConnect"], expect: "Needs you", heading: "Home", path: "/" }],
    step: 5,
    steps: [
      steam("a", steamRun(2)),
      auto("github", "b"),
      venmo("c", { answers: { req_security_check: "leave" }, messages: [venmoSecurityCheck, done(0)] }),
      auto("ynab", "d"),
      { on: "d", owner: "pause" },
      auto("readwise", "e"),
      auto("notion", "f"),
      auto("oura", "g"),
    ],
    title: "Home: seven sources in mixed states",
  }),
  defineScene({
    id: "add-catalog",
    journey: "add-source",
    pages: [
      { expect: "Steam", name: "methods", path: "/data-sources/add" },
      { expect: "No data sources match ‘unlisted-service’.", name: "no-match", path: "/data-sources/add?source_q=unlisted-service" },
      { also: ["From your signed-in browser"], expect: "You added this data source yourself. DataConnect has not checked it.", name: "unavailable-search", path: "/data-sources/add?source_q=GitHub" },
      { expect: "No data sources match ‘Twitter/X Archive’.", name: "development-search", path: "/data-sources/add?source_q=Twitter%2FX%20Archive" },
    ],
    step: 1,
    steps: [showEarlySources, { register: ["steam", "venmo", "github", "amazon", "chase", "github_browser"] }, { catalog: [{ available: "1.0.0", connector: "steam", installed: "1.0.0" }, { available: "1.0.0", connector: "venmo", installed: "1.0.0" }, { available: "1.0.0", connector: "github", installed: "1.0.0" }, { available: "1.0.0", connector: "amazon", installed: "1.0.0" }, { available: "1.0.0", connector: "chase", installed: "1.0.0" }] }],
    title: "Add a data source: the catalog with early sources enabled",
  }),
  defineScene({
    id: "add-key-form",
    journey: "add-source",
    pages: [
      { expect: "Steam", path: "/data-sources/add/steam" },
      { expect: "Matches for ‘Venmo’ are hidden.", name: "hidden-search", path: "/data-sources/add?source_q=Venmo" },
    ],
    step: 2,
    steps: [{ register: ["steam", "venmo", "github", "amazon", "chase", "github_browser"] }, { catalog: [{ available: "1.0.0", connector: "steam", installed: "1.0.0" }, { available: "1.0.0", connector: "venmo", installed: "1.0.0" }, { available: "1.0.0", connector: "github", installed: "1.0.0" }, { available: "1.0.0", connector: "amazon", installed: "1.0.0" }, { available: "1.0.0", connector: "chase", installed: "1.0.0" }] }],
    title: "Add a data source: the form for a source that takes a saved key",
  }),
  defineScene({
    id: "add-source-blocked",
    journey: "add-source",
    pages: [{ expect: "is still in testing here", path: "/data-sources/add/character-ai" }],
    step: 3,
    steps: [],
    title: "Add a data source: a browser-sign-in source this computer cannot set up yet",
  }),
  defineScene({
    dials: { catalogue: "empty" },
    id: "add-picker-empty",
    image: "deployed",
    journey: "add-source",
    pages: [{ expect: "Add a data source", path: "/data-sources/add" }],
    steps: [],
    title: "Add a data source: the server has an empty service catalog",
  }),
  defineScene({
    dials: { credentialStorage: "missing" },
    id: "add-picker-key-storage",
    journey: "add-source",
    pages: [
      { expect: "Add a data source", name: "key-search", path: "/data-sources/add?source_q=Steam" },
      { expect: "Steam", name: "key-blocked", path: "/data-sources/add/steam" },
    ],
    steps: [{ register: ["steam"] }],
    title: "Add a data source: secure key storage is missing",
  }),
  defineScene({
    id: "add-picker-existing",
    journey: "add-source",
    pages: [{ expect: "Steam", path: "/data-sources/add?source_q=Steam" }],
    steps: [steam("a", steamRun(2))],
    title: "Add a data source: an existing account and a way to add another",
  }),
  defineScene({
    dials: { catalogue: "down" },
    id: "add-picker-catalog-down",
    journey: "add-source",
    pages: [
      { expect: "DataConnect needs the internet to add a data source.", name: "failed-list", path: "/data-sources/add" },
      { expect: "DataConnect needs the internet to add a data source.", name: "failed-search", path: "/data-sources/add?source_q=unlisted-service" },
    ],
    steps: [],
    title: "Add a data source: the service list could not be checked",
  }),
  defineScene({
    dials: { catalogue: "down" },
    id: "add-picker-kept-catalog",
    journey: "add-source",
    pages: [{ expect: "Add a data source", path: "/data-sources/add" }],
    // Expire the freshly fetched list before the outage, so the server uses its saved copy.
    steps: [{ catalog: [{ available: "1.0.0", connector: "steam", installed: "1.0.0" }] }, { clock: "+6m" }],
    title: "Add a data source: the last available list",
  }),
  defineScene({
    id: "add-picker-installing",
    journey: "add-source",
    pages: [{ expect: "Adding Claude Code", holdFirstAction: true, path: "/data-sources/add/claude-code", press: gettingReadyCopy.add("Claude Code") }],
    steps: [showDeviceSources],
    title: "Add a data source: waiting for a service download",
  }),
  defineScene({
    id: "add-picker-first-key",
    journey: "add-source",
    pages: [{
      actions: [{ name: "Steam", role: "link" }],
      expect: "Steam API Key",
      path: "/data-sources/add?source_q=Steam",
      press: gettingReadyCopy.add("Steam"),
    }],
    steps: [showEarlySources],
    title: "Add a data source: enter a key after choosing a service on a fresh install",
  }),
  defineScene({
    id: "add-picker-first-signin",
    journey: "add-source",
    pages: [
      { expect: "Venmo", name: "fresh", path: "/data-sources/add" },
      { expect: "Adding Venmo", holdFirstAction: true, name: "installing", path: "/data-sources/add/venmo", press: "Add Venmo" },
      {
        actions: [{ name: "Venmo", role: "link" }],
        expect: "Connect Venmo",
        name: "form",
        path: "/data-sources/add",
      },
    ],
    steps: [showEarlySources],
    title: "Add a data source: sign in after choosing a service on a fresh install",
  }),
  defineScene({
    dials: { catalogue: "install-fails" },
    id: "add-picker-first-signin-failed",
    journey: "add-source",
    pages: [{
      actions: [{ name: "Venmo", role: "link" }],
      also: [installFailureCopy.download, gettingReadyCopy.retry],
      expect: gettingReadyCopy.failure["download-failed"]("Venmo"),
      name: "failed",
      path: "/data-sources/add",
      press: gettingReadyCopy.add("Venmo"),
    }],
    steps: [showEarlySources],
    title: "Add a data source: retry a failed first sign-in package download",
  }),
  defineScene({
    id: "add-credential-copy",
    journey: "add-source",
    pages: [
      { expect: "Enter your sign-in details", name: "details-picker", path: "/data-sources/add?source_q=Jellyfin" },
      { expect: "Your sign-in details are stored encrypted", name: "details-form", path: "/connect/static-secret/jellyfin" },
      { expect: "Enter a key", name: "key-picker", path: "/data-sources/add?source_q=YNAB" },
      { expect: "Paste it here", name: "key-form", path: "/connect/static-secret/ynab" },
    ],
    steps: [showEarlySources, { register: ["jellyfin", "ynab"] }],
    title: "Add a data source: a sign-in form and a single key have different instructions",
  }),
  defineScene({
    id: "add-picker-file-source",
    journey: "add-source",
    pages: [
      { expect: "Import a file", name: "picker", path: "/data-sources/add?source_q=Strava" },
      { expect: "Adding Strava", holdFirstAction: true, name: "installing", path: "/data-sources/add/strava", press: "Add Strava" },
      {
        actions: [{ name: "Strava Import a file", role: "link" }],
        expect: "DataConnect does not sign in to Strava.",
        name: "form",
        path: "/data-sources/add?source_q=Strava",
      },
    ],
    steps: [],
    title: "Add a data source: a file source can be installed from the picker",
  }),
  defineScene({
    id: "add-file-rejected",
    journey: "add-source",
    pages: [{
      also: ["You chose: activities.csv"],
      expect: "This isn’t a Strava account export.",
      file: { mimeType: "text/csv", name: "activities.csv", text: "Date,Description\n2026-11-24,Practice ride\n" },
      path: "/connect/manual-upload/strava",
      press: "Import",
    }],
    steps: [{ register: ["strava"] }],
    title: "Add a data source: an uploaded file has the wrong format",
  }),
  defineScene({
    dials: { catalogue: "install-fails" },
    id: "add-picker-download-failed",
    journey: "add-source",
    pages: [{
      also: [installFailureCopy.download, gettingReadyCopy.retry],
      expect: gettingReadyCopy.failure["download-failed"]("Claude Code"),
      path: "/data-sources/add/claude-code",
      press: gettingReadyCopy.add("Claude Code"),
    }],
    steps: [showDeviceSources],
    title: "Add a data source: fetching support for a service fails",
  }),
  defineScene({
    id: "add-picker-developer-mode",
    journey: "add-source",
    pages: [
      { absent: ["No data sources match"], expect: "Twitter/X Archive", name: "development-search", path: "/data-sources/add?source_q=Twitter%2FX%20Archive" },
      { also: ["Open sign-in settings"], expect: "Sign-in for Google Calendar needs to be set up on this server.", name: "sign-in-settings-missing", path: "/data-sources/add/google-calendar" },
    ],
    steps: [{ register: ["google_calendar"] }, showEarlySources, showDeviceSources],
    title: "Add a data source: experimental source search and a missing sign-in app",
  }),
  defineScene({
    id: "add-picker-development-direct",
    journey: "add-source",
    pages: [{ also: ["is still in testing here"], expect: "Twitter/X Archive", path: "/data-sources/add/twitter-archive" }],
    steps: [showDeviceSources],
    title: "Add a data source: a direct link to a development service",
  }),
  defineScene({
    id: "add-key-submitted-accepted",
    journey: "add-source",
    pages: [{ expect: "Your owned games", heading: "Steam records were copied", name: "first-sync", path: "/connect/status/{conn:a}" }],
    step: 5,
    steps: [{ form: { as: "a", button: "Connect Steam", connector: "steam", fill: { "Steam identity": "76561198000000000", "Steam API Key": "ABCDEF0123456789ABCDEF0123456789" }, first: steamRun(2), path: "/connect/static-secret/steam" } }],
    title: "Add a data source: the Steam form filled in and accepted, landing on the first sync",
  }),
  defineScene({
    id: "add-key-submitted-rejected",
    journey: "add-source",
    pages: [{ expect: "Steam didn’t accept the key", name: "first-sync", path: "/connect/status/{conn:a}" }],
    step: 6,
    steps: [{ form: { as: "a", button: "Connect Steam", connector: "steam", fill: { "Steam identity": "76561198000000000", "Steam API Key": "WRONGKEY0000000000000000000000000" }, first: { messages: [failedDone("invalid_credentials", "Steam rejected the key")] }, path: "/connect/static-secret/steam" } }],
    title: "Add a data source: the Steam form filled in with a key Steam rejects",
  }),
  defineScene({
    id: "add-signin-form",
    journey: "add-source",
    pages: [{ expect: "Venmo", name: "signin-form", path: "/data-sources/add/venmo" }],
    step: 7,
    steps: [{ register: ["venmo"] }, { catalog: [{ available: "1.0.0", connector: "venmo", installed: "1.0.0" }] }],
    title: "Add a data source: the form for a service that signs in through a browser, package installed",
  }),
  defineScene({
    id: "add-signin-form-submitted",
    journey: "add-source",
    pages: [{ expect: "Venmo", heardOnce: ["Step 1 of 2: Sign in", "Use the page above."], name: "helper", path: "/sync-history/{run:a}/stream?auto_open=1" }],
    step: 8,
    steps: [
      { register: ["venmo"] },
      { catalog: [{ available: "1.0.0", connector: "venmo", installed: "1.0.0" }] },
      {
        form: {
          as: "a",
          button: "Connect Venmo",
          connector: "venmo",
          fill: { "Venmo password": "scene-password", "Venmo phone": "sam@example.com" },
          first: {
            answers: { req_sign_in: "leave" },
            messages: [{ kind: "manual_action", message: "Sign in to Venmo in the browser", request_id: "req_sign_in", timeout_seconds: 600, type: "INTERACTION" } as unknown as SceneMessage, done(0)],
          },
          path: "/data-sources/add/venmo",
        },
      },
    ],
    title: "Add a data source: the Venmo sign-in form filled in, then the sign-in browser opens",
  }),
  defineScene({
    id: "add-setup-in-progress",
    journey: "add-source",
    pages: [{ expect: "Venmo", path: "/connect/status/{conn:a}" }],
    step: 4,
    steps: [{ as: "a", draft: "venmo" }],
    title: "Add a data source: setup started, sign-in not saved",
  }),
  defineScene({
    id: "settings-default",
    journey: "settings",
    pages: [{ expectedConsole: [{ match: "status of 409", why: "The scene stack has no background service, so the reachability reads answer 409 and the page says so." }], expect: "Settings", name: "settings", path: "/settings" }, { expectedConsole: [{ match: "status of 409", why: "The scene stack has no background service, so the reachability reads answer 409 and the page says so." }], expect: "Remote access", name: "remote-access", path: "/settings/remote-access" }],
    step: 1,
    steps: [],
    title: "Settings: a fresh server, remote access off",
  }),
  defineScene({
    id: "settings-sections",
    journey: "settings",
    pages: [
      { expect: "My sign-in", name: "sign-in", path: "/settings/password-and-sign-in" },
      { expect: "Data source updates", name: "packages", path: "/settings/data-source-updates" },
      { expect: "For developers", name: "for-developers", path: "/settings/for-developers" },
      { expect: "Data sources still in development", name: "legacy-developer-mode", path: "/settings#developer-mode" },
      { expect: "Scripts and tools with full access", name: "tokens", path: "/server-checks/access-for-scripts-and-tools" },
      { expect: "Notifications", name: "notifications", path: "/notifications" },
      { expect: "Privacy", name: "privacy", path: "/privacy" },
      { expectedConsole: [{ match: "status of 409", why: "The scene stack has no background service, so the reachability reads answer 409 and the page says so." }], expect: "Troubleshooting", name: "technical", path: "/settings/technical" },
      { expect: "Collectors", name: "collectors", path: "/device-exporters" },
      { expect: "Webhooks", name: "webhooks", path: "/webhooks" },
      { expectedConsole: [{ match: "status of 409", why: "The scene stack has no background service, so the reachability reads answer 409 and the page says so." }], expect: "Troubleshooting", name: "server", path: "/server-checks" },
      { expectedConsole: [{ match: "status of 409", why: "The scene stack has no background service, so the reachability reads answer 409 and the page says so." }], expect: "Troubleshooting", name: "troubleshooting", path: "/settings/troubleshooting" },
      { expect: "Sign-in apps", name: "provider-apps", path: "/server-checks/sign-in-apps-for-data-sources" },
    ],
    step: 2,
    steps: [{ enableEarlyFeature: "Data sources that copy from your own devices" }],
    title: "Settings: each section as it loads on a fresh server",
  }),
  defineScene({
    id: "apps-connect-an-app",
    journey: "apps",
    pages: [{ expect: "Connect an app", path: "/connect-an-app" }],
    step: 2,
    steps: [],
    title: "Connect an app: the address to give an assistant, remote access off",
  }),
  defineScene({
    id: "apps-none",
    journey: "apps",
    pages: [{ expect: "Apps", path: "/apps" }],
    step: 1,
    steps: [],
    title: "Apps that can read: none",
  }),
  defineScene({
    id: "apps-one-app",
    journey: "apps",
    pages: [{ expect: "Scene Assistant", path: "/apps" }],
    step: 3,
    steps: [steam("a", steamRun(2)), { grant: { as: "g", client: "Scene Assistant", source: "steam", streams: ["owned_games", "profile"] } }],
    title: "Apps that can read: one app with access to Steam, granted through the real consent flow",
  }),
  defineScene({
    id: "apps-access-revoked",
    journey: "apps",
    // The revoked approval is separate from DataConnect's own pages, which stay listed.
    pages: [{
      actions: [{ name: "1 app no longer has access", role: "button" }],
      also: ["DataConnect’s own pages", "Removed just now", "Connect an app"],
      absent: ["Can read your data", "No longer have access", "Full access"],
      expect: "Scene Assistant",
      path: "/apps",
    }, {
      absent: ["Connected apps"],
      expect: "Technical details for connecting an app",
      path: "/connect-an-app/technical",
    }],
    step: 4,
    steps: [steam("a", steamRun(2)), { grant: { as: "g", client: "Scene Assistant", source: "steam", streams: ["owned_games"] } }, { revokeGrant: "g" }],
    title: "Apps that can read: the owner revoked an app's access",
  }),
] as const
