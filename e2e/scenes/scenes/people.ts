// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The admin's half of People (mock-1202: people-alone, people-full, invite-link, before-invite-pass).
 * Every person and invitation is made through the server's own routes (people-steps.ts).
 */
import { defineScene } from "../scene-types.ts"
import { steam, steamRun } from "./kit.ts"

// The origin the server advertises: the invitation link is built on it, as on a server with an outside address.
const advertisedOrigin = "https://home.scene.example"
const roster = { expect: "People", heading: "People", name: "people", path: "/settings/people" } as const

/** The check passed, with the admin's sign-in name fixed: what an install shows once someone can be invited. */
const checked = [steam("a", steamRun(2)), { firstInvite: { name: "Sam Rivera", signInName: "sam" } }] as const

/** The admin's name and sign-in name, typed on the before-invite page. */
const fillCheck = [
  { fill: "Sam Rivera", name: "Your name", role: "textbox" },
  { fill: "sam", name: "Your sign-in name", role: "textbox" },
] as const

export const peopleScenes = [
  defineScene({
    id: "people-alone",
    title: "People: only the admin, before anyone has been invited",
    steps: [{ firstInvite: { name: "Sam Rivera", signInName: "sam" } }],
    pages: [{
      ...roster,
      also: ["Sam Rivera", "You", "No data yet", "Invite someone"],
      absent: ["Invitations", "—", "How they sign in", "Password"],
      expect: "Invite someone to keep their own data here. You can’t see theirs and they can’t see yours in DataConnect.",
    }],
  }),
  defineScene({
    id: "people-full",
    title: "People: the admin, a member, a paused member and one invitation waiting",
    steps: [
      ...checked,
      { person: { name: "Maya Rivera", signInName: "maya" } },
      { person: { name: "Jo Rivera", paused: true, signInName: "jo" } },
      { invitation: { name: "Alex Rivera" } },
    ],
    pages: [{ ...roster, also: ["Sam Rivera", "You", "Maya Rivera", "Jo Rivera", "Paused", "Let back in", { in: "Invitations", text: "Alex Rivera" }, "Invited · expires in 7 days"], absent: ["—", "How they sign in", "Password", "0 B"], expect: "Invitations" }],
  }),
  defineScene({
    id: "invite-link",
    advertisedOrigin,
    title: "People: the admin makes an invitation link and can copy it",
    // No source here: a scene that advertises an outside address cannot add one through the unauthenticated setup route.
    steps: [{ firstInvite: { name: "Sam Rivera", signInName: "sam" } }, { person: { name: "Maya Rivera", signInName: "maya" } }],
    pages: [{
      changesWorld: true,
      expect: "Invite Alex",
      name: "invite-link",
      path: roster.path,
      actions: [
        { name: "Invite someone", role: "button" },
        { fill: "Alex Rivera", name: "Name", role: "textbox" },
        { name: "Make invite link", role: "button" },
      ],
      also: ["Send it only to Alex.", "This link works once and expires in 7 days."],
    }],
  }),
  defineScene({
    id: "before-invite-pass",
    title: "Before you invite someone: everything here is the admin's, so Continue opens the invite form",
    steps: [
      steam("a", steamRun(2)),
      steam("b", steamRun(2)),
      { grant: { allConnections: true, as: "g", client: "Scene Assistant", source: "steam", streams: ["owned_games"] } },
    ],
    pages: [{
      actions: [...fillCheck, { name: "Continue", role: "button" }],
      changesWorld: true,
      expect: "Invite someone",
      heading: "Invite someone",
      name: "before-invite-pass",
      path: "/settings/people/before-invite",
    }],
  }),
  defineScene({
    id: "before-invite-unowned",
    title: "Before you invite someone: a data source and apps saved before the admin's sign-in, made theirs with one button; records of a removed data source kept on Data sources",
    steps: [
      steam("a", steamRun(2)),
      {
        store: "app documents under an owner id that matches no person",
        why: "A server set up before it had people kept what it saved under the owner id of that time; no owner or runtime path writes such an id now",
        sql: [
          "INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('doc_scene_unowned_1', 'owner_before_sign_in', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
          "INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('doc_scene_unowned_2', 'owner_before_sign_in', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        ],
      },
      {
        store: "a paused data source under an owner id that matches no person",
        why: "The same server kept a data source under that owner id; paused, so nothing runs it while the scene looks",
        sql: [
          "INSERT INTO connector_instances (connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind, source_binding_key, source_binding_json, created_at, updated_at) VALUES ('cin_scene_before_sign_in', 'owner_before_sign_in', 'steam', 'Steam', 'paused', 'account', 'scene-before-sign-in', '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        ],
      },
      // A second Steam account that syncs for real, so its records are kept the way a sync keeps them.
      steam("removed", steamRun(2), "Old account", "76561190000000009"),
      {
        store: "a data source row deleted under its records",
        why: "Records keep their data source's id and have no foreign key to it; a data source removed before the server had people left its records behind, which no runtime path does now",
        sql: ["DELETE FROM connector_instances WHERE connector_instance_id = '{conn:removed}'"],
      },
    ],
    pages: [
      {
        actions: [...fillCheck, { name: "Continue", role: "button" }],
        also: ["Make them mine"],
        changesWorld: true,
        expect: "This server holds some things saved before your sign-in was set up: 1 data source and 2 apps. Only you have ever had an account here, so they are yours.",
        // The panel opens over the page, so its heading is the one a person reads.
        heading: "Already on this server",
        name: "before-invite-unowned",
        path: "/settings/people/before-invite",
      },
      {
        actions: [...fillCheck, { name: "Continue", role: "button" }, { name: "Make them mine", role: "button" }],
        changesWorld: true,
        expect: "Invite someone",
        heading: "Invite someone",
        name: "before-invite-unowned-assigned",
        path: "/settings/people/before-invite",
      },
      {
        // The check gave the removed data source back on its own: last, in the archived group, never offered a sync.
        // It is named by its service alone, never by a date or a number, and gives no live Steam account a number. A live
        // account may still show its own date, so only numbers are forbidden page-wide. Its line under the name says
        // where it came from, then what it saved.
        absent: ["Sync now", "Account 1", "Account 2"],
        also: [
          "These data sources no longer sync.",
          { in: "Archived · 1", text: "Steam" },
          { in: "Archived · 1", text: "Saved from a data source that was removed." },
        ],
        expect: "Archived · 1",
        heading: "Data sources",
        name: "before-invite-unowned-removed-source",
        path: "/data-sources",
      },
      {
        // Its own page: which apps can read it, and an app offered, since the approval chooser offers it.
        absent: ["Sync now", "No app can read this yet."],
        also: ["No app can read this.", "Connect an app"],
        expect: "Saved from a data source that was removed.",
        name: "before-invite-unowned-archived-page",
        path: "/data-sources/{conn:removed}",
      },
      {
        // Home lists connected data sources only; the archived entry is not one. Its records still count among today's,
        // and the feed names them "Steam (removed)": never by a date or a number, and the live Steam gets no number.
        absent: ["Archived", "Saved from a data source that was removed.", "Account 1", "Account 2"],
        also: ["6 new records today from 2 data sources.", "Steam · added Jan 1", "Steam (removed)"],
        expect: "Today",
        name: "before-invite-unowned-home",
        path: "/",
      },
    ],
  }),
] as const
