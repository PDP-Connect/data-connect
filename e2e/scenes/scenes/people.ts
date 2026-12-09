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
      also: ["Sam Rivera", "You", "Nothing stored yet", "Invite someone"],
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
    title: "Before you invite someone: the check passes and says what is the admin's",
    steps: [
      steam("a", steamRun(2)),
      steam("b", steamRun(2)),
      { grant: { allConnections: true, as: "g", client: "Scene Assistant", source: "steam", streams: ["owned_games"] } },
    ],
    pages: [{
      actions: [
        { fill: "Sam Rivera", name: "Your name", role: "textbox" },
        { fill: "sam", name: "Your sign-in name", role: "textbox" },
        { name: "Check", role: "button" },
      ],
      also: ["Check what is already here", "Before someone else joins, everything already here needs to belong to you.", "Invite someone"],
      changesWorld: true,
      expect: "Everything here is yours.",
      heading: "Before you invite someone",
      name: "before-invite-pass",
      reloadAfterActions: true,
      path: "/settings/people/before-invite",
    }],
  }),
  defineScene({
    id: "before-invite-unowned",
    title: "Before you invite someone: records nobody owns, then assigned to the admin with one button",
    steps: [
      steam("a", steamRun(2)),
      {
        store: "records with no owner",
        why: "A server that was set up before it had people can hold records copied in with no owner; no owner or runtime path makes one",
        sql: [
          "INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('doc_scene_unowned_1', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
          "INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('doc_scene_unowned_2', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        ],
      },
    ],
    pages: [
      {
        actions: [...fillCheck, { name: "Check", role: "button" }],
        also: [
          "Check what is already here",
          "2 records aren’t assigned to anyone. They were copied before this server had people. Make them yours to turn on inviting.",
          "Make them mine",
        ],
        changesWorld: true,
        expect: "Make them mine",
        heading: "Before you invite someone",
        name: "before-invite-unowned",
        path: "/settings/people/before-invite",
      },
      {
        actions: [...fillCheck, { name: "Check", role: "button" }, { name: "Make them mine", role: "button" }],
        also: ["Check what is already here", "Everything here is yours.", "Invite someone"],
        changesWorld: true,
        expect: "Everything here is yours.",
        heading: "Before you invite someone",
        name: "before-invite-unowned-assigned",
        path: "/settings/people/before-invite",
      },
    ],
  }),
] as const
