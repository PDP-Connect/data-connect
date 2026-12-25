// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { defineScene, done, record } from "../scene-types.ts"
import { verifiedSceneClient } from "../verified-client.ts"
import { failedDone, hold, skip, steam, steamProfile, steamRun, venmo, venmoSecurityCheck } from "./kit.ts"
import { largeAccountConnections } from "./large-account.ts"
import { gapSentence } from "../../../apps/console/src/app/(console)/lib/gap-reason-sentence.ts"
import { sourceRecordLabel } from "../../../apps/console/src/app/(console)/lib/source-record-label.ts"
import steamManifest from "../../../reference-implementation/test/fixtures/shipped-manifests/connectors/steam/manifest.json" with { type: "json" }
import { APP_ACCESS_REMOVAL_FAILED } from "../../../apps/console/src/app/(console)/apps/app-action-words.ts"
import { PEOPLE_SIGN_IN_INTRO, PEOPLE_SIGN_IN_TITLE } from "../../../apps/console/src/app/(console)/settings/how-people-sign-in/provider-settings-words.ts"
import {
  REMOVE_ERASE_LABEL,
  REMOVE_ERASE_SUBMIT_LABEL,
  REMOVE_KEEP_CHOICE,
  removeSourceConsequence,
  removeSourceLabel,
} from "../../../apps/console/src/app/(console)/sources/[connector]/source-detail-copy.ts"
import { REMOVE_KEEP_LABEL } from "../../../apps/console/src/app/(console)/sources/sources-copy.ts"

const notCopiedHeading = "Not copied this time"
const steamFriends = sourceRecordLabel("friends", steamManifest.streams)
const removePath = "/data-sources/{conn:a}"
const removeSource = "Steam"
const openRemove = {
  role: "button",
  name: `${removeSourceLabel(removeSource)} ${removeSourceConsequence(removeSource)}`,
} as const
const longAccountNames = [
  "MeadowbrookHouseholdSharedArchiveForReadingAndGames",
  "JuniperHarborWeekendAccountForReadingAndGames",
] as const

export const importantViewScenes = [
  defineScene({
    id: "approval-picker-one-unchecked",
    title: "An app asks the owner to choose from one data source, with nothing selected",
    steps: [steam("a", steamRun(2)), { picker: { as: "p", client: "Scene Assistant" } }],
    pages: [
      { path: "/oauth/authorize?{picker:p}", name: "approval-picker", expect: "Choose at least one data source." },
    ],
  }),
  defineScene({
    id: "approval-picker-large",
    title: "An app asks the owner to choose from 34 data sources",
    steps: [...largeAccountConnections, { picker: { as: "p", client: "Scene Assistant" } }],
    pages: [
      { path: "/oauth/authorize?{picker:p}", name: "approval-picker", expect: "0 of 34 chosen" },
      { path: "/oauth/authorize?{picker:p}", name: "24-hours", actions: [{ role: "button", name: "Select all" }, { select: "For how long", value: "once" }], expect: "34 data sources" },
      { path: "/oauth/authorize?{picker:p}", name: "some-chosen-one-open", actions: [{ role: "checkbox", name: "USAA, " }, { role: "checkbox", name: "Oura, " }, { role: "button", name: "types of data for Oura" }], expect: "2 of 34 chosen" },
      { path: "/oauth/authorize?{picker:p}", name: "more-about-your-data", actions: [{ role: "button", name: "More about your data" }], expect: "If you ask it to delete your data" },
    ],
  }),
  defineScene({
    id: "approval-picker-no-sources",
    title: "An app asks for access before the owner has connected their first data source",
    steps: [{ picker: { as: "p", client: "Scene Assistant" } }],
    pages: [{ path: "/oauth/authorize?{picker:p}", name: "empty-picker", expect: "You have no data sources yet" }],
  }),
  defineScene({
    id: "approval-chatgpt-one-source",
    title: "ChatGPT asks for access with one data source connected",
    steps: [steam("a", steamRun(2)), { picker: { as: "p", client: "ChatGPT", returnTarget: "chatgpt" } }],
    pages: [{ path: "/oauth/authorize?{picker:p}", name: "chatgpt-one-source", expect: "Choose at least one data source.", also: ["ChatGPT", "Steam"] }],
  }),
  defineScene({
    id: "approval-chatgpt-no-sources",
    title: "ChatGPT asks for access before any data source is connected",
    steps: [{ picker: { as: "p", client: "ChatGPT", returnTarget: "chatgpt" } }],
    pages: [{ path: "/oauth/authorize?{picker:p}", name: "chatgpt-no-sources", expect: "You have no data sources yet", also: ["ChatGPT", "Add a data source"] }],
  }),
  defineScene({
    id: "sync-detail-stopped",
    title: "A sync the owner stopped before it finished",
    steps: [
      steam("a", { messages: [steamProfile, hold] }),
      { cancelRun: "a" },
    ],
    pages: [
      { path: "/sync-history/{run:a}", expect: "You started this sync and stopped it before it finished." },
      {
        path: "/sync-history/{run:a}/technical",
        expect: "It was stopped before it finished.",
        absent: ["This sync was cancelled.", "Known source gaps"],
      },
    ],
  }),
  defineScene({
    id: "sync-detail-with-gaps",
    title: "A sync saved games but could not get friends",
    steps: [
      steam("a", steamRun(2)),
      { run: "a", via: "owner", script: steamRun(2, [skip("friends", "rate_limited", "Steam asked to slow down")]) },
    ],
    pages: [{
      path: "/sync-history/{run:a}",
      expect: notCopiedHeading,
      also: [
        { in: notCopiedHeading, text: steamFriends },
        { in: notCopiedHeading, text: gapSentence("rate_limited", steamManifest.display_name) },
        { in: notCopiedHeading, text: "A later sync can try to copy these records again." },
      ],
    }],
  }),
  defineScene({
    id: "source-sign-in-expired",
    title: "A connected data source asks the owner to sign in again",
    steps: [
      venmo("a", { messages: [venmoSecurityCheck, record("profile", "u_scene_owner", { id: "u_scene_owner", username: "cedar-studio" }), done(1)] }),
      { run: "a", via: "owner", script: { messages: [failedDone("session_expired", "Venmo ended the session")] } },
    ],
    pages: [{ path: "/data-sources/{conn:a}", expect: "Venmo asked for a new sign-in." }],
  }),
  defineScene({
    id: "approval-review-unverified",
    title: "Review the exact Steam data an unverified app requested",
    steps: [
      steam("a", steamRun(2)),
      { request: { as: "r", client: "Scene Assistant", source: "steam", streams: ["owned_games"], review: true } },
    ],
    pages: [{ path: "/apps/approvals/{approval:r}", expect: "An app wants to read Steam" }],
  }),
  defineScene({
    id: "approval-review-verified-domain",
    title: "Review the exact Steam data an app with a verified domain requested",
    steps: [
      steam("a", steamRun(2)),
      { request: { as: "reviewed", client: verifiedSceneClient.client_name, source: "steam", streams: ["owned_games"], review: true, verifiedDomain: true } },
    ],
    pages: [
      { path: "/consent?request_uri={request:reviewed}", name: "server-review", expect: "verified at field-journal.example", absent: ["unverified", "set up on this server"] },
    ],
  }),
  defineScene({
    id: "approval-server-single-request",
    title: "The server draws the approval of one specific request",
    steps: [
      steam("a", steamRun(2)),
      { request: { as: "r", client: "Scene Assistant", source: "steam", streams: ["owned_games"], review: true } },
    ],
    pages: [{ path: "/consent?request_uri={request:r}", name: "server-review", expect: "Allow all of this, or don’t allow it." }],
  }),
  defineScene({
    id: "approval-review-expired",
    title: "The owner opens the review after the request has expired",
    steps: [
      steam("a", steamRun(2)),
      { request: { as: "r", client: "Scene Assistant", source: "steam", streams: ["owned_games"], review: true } },
      { clock: "+2d" },
    ],
    pages: [{ path: "/consent?request_uri={request:r}", name: "expired-review", expect: "Nothing was shared" }],
  }),
  defineScene({
    id: "home-setup-needs-attention",
    title: "Home shows a waiting security code under Today, with one source and no app yet",
    steps: [
      steam("a", steamRun(2)),
      venmo("b", { answers: { req_security_check: "leave" }, messages: [venmoSecurityCheck, done(0)] }),
    ],
    pages: [{ absent: ["Set up DataConnect"], expect: "Venmo is waiting for a security code", heading: "Today", path: "/" }],
  }),
  defineScene({
    id: "page-could-not-load",
    title: "A page cannot open while the rest of the server still answers",
    steps: [],
    pages: [{
      path: "/search",
      failRead: "^/owner/session$",
      captureFault: "error",
      expect: "This page couldn’t load.",
    }],
  }),
  defineScene({
    id: "explore-still-loading",
    title: "Explore offers to reload after the initial read stalls",
    steps: [],
    pages: [{
      path: "/explore",
      beforeRecovery: "Loading records.",
      captureFault: "loading-after-deadline",
      delayRead: "^/_ref/connector-manifests(?:[?]|$)",
      expect: "This page didn’t finish loading.",
      also: ["Reload"],
    }],
  }),
  defineScene({
    id: "explore-reads-failed",
    title: "Explore cannot load its records and offers Try again",
    steps: [steam("a", steamRun(2))],
    pages: [{
      path: "/explore",
      failRead: "^/_ref/connector-manifests(?:[?]|$)",
      captureFault: "error",
      // A manifest read that fails takes the whole view to the page's error screen; "Couldn’t load records." is the feed's own message.
      expect: "Try again",
      also: ["Back to Home"],
    }],
  }),
  defineScene({
    id: "home-server-unavailable",
    title: "Home cannot reach the server",
    steps: [],
    pages: [{
      path: "/",
      unavailableRead: "^/_ref/(?:approvals|connectors|dataset/summary)(?:\\?|$)",
      captureFault: "server-unavailable",
      expect: "Home couldn’t load because DataConnect couldn’t reach your server.",
    }],
  }),
  defineScene({
    id: "source-remove-confirm",
    title: "Remove a data source, with each of the two choices selected in turn",
    steps: [steam("a", steamRun(2), removeSource), { clock: "+2d" }],
    pages: [
      { path: removePath, name: "keep-records", actions: [openRemove], expect: REMOVE_KEEP_CHOICE },
      {
        path: removePath,
        name: "delete-records",
        actions: [openRemove, { role: "radio", name: REMOVE_ERASE_LABEL }],
        expect: REMOVE_ERASE_SUBMIT_LABEL,
      },
      {
        path: removePath,
        name: "keep-records-read-failed",
        actions: [openRemove],
        failReadBeforePress: "^/_ref/connectors[?].*sources_visibility=1",
        press: REMOVE_KEEP_LABEL,
        expect: APP_ACCESS_REMOVAL_FAILED,
      },
    ],
  }),
  defineScene({
    id: "activity-long-account-names",
    title: "Activity after an app reads from two sources with long one-word account names",
    steps: [
      steam("a", steamRun(2), `Steam - ${longAccountNames[0]}`, "76561190000000001"),
      steam("b", steamRun(2), `Steam - ${longAccountNames[1]}`, "76561190000000002"),
      { grant: { as: "g", allConnections: true, client: "Scene Assistant", source: "steam", streams: ["owned_games"] } },
      {
        store: "read history for two accounts",
        why: "The scene's live read endpoint records one connector-wide event. Show two previous reads with individual account attribution.",
        sql: ["a", "b"].map(account => `INSERT INTO spine_events
          (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
           subject_type, subject_id, object_type, object_id, status, grant_id, client_id, source_kind,
           source_id, connector_instance_id, data_json, version)
          SELECT 'scene-read-${account}', 'disclosure.served', g.issued_at, g.issued_at,
            'scn_reference_default', 'scene-read-trace-${account}', 'client', g.client_id,
            'owner', g.subject_id, 'grant', g.grant_id, 'succeeded', g.grant_id, g.client_id,
            'connector', json_extract(g.grant_json, '$.source.id'), '{conn:${account}}',
            '{"query_shape":"record_list","record_count":2}', 'reference.spine.v1'
          FROM grants g`),
      },
    ],
    pages: [{ path: "/activity", expect: longAccountNames[1] }],
  }),
  defineScene({
    id: "people-invite-unavailable",
    title: "An invitation opened without a token",
    steps: [],
    pages: [{
      path: "/invite",
      heading: "This invite can’t be used any more",
      expect: "Ask the person who invited you for a new one.",
    }],
  }),
  defineScene({
    id: "people-sign-in-settings",
    title: "Choose how invited people sign in",
    steps: [],
    pages: [{
      path: "/settings/how-people-sign-in",
      heading: PEOPLE_SIGN_IN_TITLE,
      expect: PEOPLE_SIGN_IN_INTRO,
    }],
  }),
  defineScene({
    id: "people-roster",
    title: "See who can sign in to this server",
    steps: [],
    pages: [{
      path: "/settings/people",
      heading: "People",
      expect: "Invite someone to keep their own data here.",
    }],
  }),
  defineScene({
    id: "people-storage",
    title: "See the space the server and each person use",
    steps: [],
    pages: [{
      path: "/settings/storage",
      heading: "Storage",
      expect: "Space used by each person",
    }],
  }),
] as const
