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
const checked = [steam("a", steamRun(2)), { firstInvite: { signInName: "sam" } }] as const

export const peopleScenes = [
  defineScene({
    id: "people-alone",
    title: "People: only the admin, before anyone has been invited",
    steps: [],
    pages: [{ ...roster, also: ["Just you so far.", "Invite someone"], absent: ["Invitations"], expect: "Just you so far." }],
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
    pages: [{ ...roster, also: ["Maya Rivera", "Jo Rivera", "Paused", { in: "Invitations", text: "Alex Rivera" }, "Invited · expires in 7 days"], expect: "Invitations" }],
  }),
  defineScene({
    id: "invite-link",
    advertisedOrigin,
    title: "People: the admin makes an invitation link and can copy it",
    // No source here: a scene that advertises an outside address cannot add one through the unauthenticated setup route.
    steps: [{ firstInvite: { signInName: "sam" } }, { person: { name: "Maya Rivera", signInName: "maya" } }],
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
        { fill: "sam", name: "Your sign-in name", role: "textbox" },
        { name: "Check", role: "button" },
      ],
      also: ["Check what is already here", "Every data source, record, app, token, collector, schedule and alert must belong to you.", "Invite someone"],
      changesWorld: true,
      expect: "Everything here is yours.",
      heading: "Before you invite someone",
      name: "before-invite-pass",
      path: "/settings/people/before-invite",
    }],
  }),
] as const
