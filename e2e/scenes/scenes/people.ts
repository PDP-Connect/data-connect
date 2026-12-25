// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One scene for each approved People page (the design's mock pages, by file name), in the state the
 * page is for: the admin alone or with a household; an invited, a paused and a removed person;
 * signed out; sign-in through a service; an invitation pending, expired and used; each step of
 * joining; a person's own pages. People, sign-in names and the sign-in service are made up.
 *
 * A scene that cannot reach its page's state says why in `notReached`, and still photographs the
 * nearest state it reaches, so the comparison shows the gap instead of hiding it.
 */

import { defineScene, missingBackgroundReachability, type SceneStep } from "../scene-types.ts"
import { steam, steamRun } from "./kit.ts"
import { PRACTICE_RECOVERY_CODE } from "../practice-recovery-code.ts"

/** Passwords for the made-up people: long and uncommon, as the join form asks. */
const MAYA_PASSWORD = "lantern-orchard-maya-2026"
const JO_PASSWORD = "copper-meadow-jo-2026"
const ADA_PASSWORD = "river-lantern-ada-2026"

/** A made-up sign-in service, turned on by a direct write: the scene world has no sign-in service stand-in. */
const SERVICE = { issuer: "https://sign-in.hearth.example", label: "Hearth Sign-in" } as const
const NO_SERVICE_STAND_IN =
  "the scene world has no sign-in service stand-in (no OpenID provider answers a sign-in; e2e/household-provider-fixture.mjs exists but is not wired into scenes)"

const admin: SceneStep = { adminDisplayName: "Sam Rivera", adminSignInName: "sam" }
const invite = (as: string, name: string): SceneStep => ({ invite: { as, name } })
const join = (as: string, signInName: string, password: string): SceneStep => ({ accept: { invite: as, password, signInName } })

/** The admin's own Steam source, then the admin named and two people who joined; Alex's invitation is still open. */
const household: SceneStep[] = [
  steam("a", steamRun(2)),
  admin,
  invite("maya", "Maya Rivera"),
  join("maya", "maya", MAYA_PASSWORD),
  invite("jo", "Jo Park"),
  join("jo", "jo", JO_PASSWORD),
  invite("alex", "Alex Rivera"),
]

/** Maya joined and added her own Steam source. */
const memberWithSource: SceneStep[] = [
  admin,
  invite("maya", "Maya Rivera"),
  join("maya", "maya", MAYA_PASSWORD),
  { actAs: "maya" },
  steam("m", steamRun(3), undefined, "76561190000000009"),
]

/** Maya's own source, and an app she approved that has read from it. */
const memberWithApp: SceneStep[] = [
  ...memberWithSource,
  { grant: { as: "g", client: "Practice Assistant", readStream: "owned_games", source: "steam", streams: ["owned_games"] } },
]

/** The service is on; Jo signs in only through it (no password), Maya through both. */
const serviceOn = (people: readonly ("jo" | "maya")[]): SceneStep => ({
  store: "sign-in service on",
  why: `Turning a sign-in service on needs a passed test sign-in against the service: ${NO_SERVICE_STAND_IN}.`,
  sql: [
    `INSERT INTO people_oidc_config(slot, revision, issuer, client_id, label) VALUES ('active', 'scene-service-1', '${SERVICE.issuer}', 'dataconnect', '${SERVICE.label}')`,
    ...people.map(name => `INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, contact)
      SELECT '${SERVICE.issuer}', 'hearth-${name}', person_id, '${name}@hearth.example' FROM people WHERE sign_in_name = '${name}'`),
    ...(people.includes("jo") ? ["UPDATE people SET verifier_json = NULL WHERE sign_in_name = 'jo'"] : []),
  ],
})

const people = "/settings/people"
const inviteLink = (as: string) => `/invite#token={invite:${as}}`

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
        // The first page's Continue saved the admin's name, so the step now asks only for the sign-in name.
        actions: [fillCheck[1], { name: "Continue", role: "button" }, { name: "Make them mine", role: "button" }],
        changesWorld: true,
        expect: "Invite someone",
        heading: "Invite someone",
        name: "before-invite-unowned-assigned",
        path: "/settings/people/before-invite",
      },
      {
        // The check gave the removed data source back on its own: last, in the archived group, never offered a sync.
        // Both current unnamed accounts need distinct labels. The removed source has its own group and service name.
        absent: ["Sync now"],
        also: [
          "Steam · Account 1",
          "Steam · Account 2",
          "These data sources no longer sync.",
          { in: "Removed · 1", text: "Steam" },
          { in: "Removed · 1", text: "Saved from a data source that was removed." },
        ],
        expect: "Removed · 1",
        heading: "Data sources",
        name: "before-invite-unowned-removed-source",
        path: "/data-sources",
      },
      {
        // Its own page: what can read it (here the scene's own key, which has full access), and an app offered, since the
        // approval chooser offers it.
        absent: ["Sync now", "No app can read this.", "No app can read your data yet.", "Account 1", "Account 2"],
        also: [{ in: "Full access", text: "DataConnect console" }, "Connect an app"],
        expect: "Saved from a data source that was removed.",
        name: "before-invite-unowned-archived-page",
        path: "/data-sources/{conn:removed}",
      },
      {
        // Home lists connected data sources only; the archived entry is not one. Its records still count among today's,
        // and the feed names them "Steam (removed)" alongside the named current accounts.
        absent: ["Removed ·", "Saved from a data source that was removed."],
        also: ["6 new records today from 2 data sources.", "Steam · Account 1", "Steam · Account 2", "Steam (removed)"],
        expect: "New in your data",
        heading: "Home",
        name: "before-invite-unowned-home",
        path: "/",
      },
    ],
  }),
  defineScene({
    id: "storage",
    title: "Space used by each person, and the server's total",
    notReached:
      "Integration has no 'Space used by each person' section and no server total; only the People list's Space used column, shown here.",
    steps: household,
    pages: [{ path: people, heading: "People", expect: "Maya Rivera" }],
  }),
  defineScene({
    id: "invite-local-network",
    title: "Invite: remote access is off and the server has only a home-network address",
    advertisedOrigin: "http://192.168.1.20:8787",
    steps: [steam("a", steamRun(2)), admin],
    pages: [{
      path: people,
      actions: [{ role: "button", name: "Invite someone" }],
      expect: "Other people can only reach this DataConnect from the same network.",
    }],
  }),
  defineScene({
    id: "invite-desktop",
    title: "Invite: DataConnect runs on this computer and has only this computer's address",
    steps: [steam("a", steamRun(2)), admin],
    pages: [{
      path: people,
      actions: [{ role: "button", name: "Invite someone" }],
      expect: "Other people cannot reach this DataConnect yet. Turn on remote access first.",
      expectedConsole: [missingBackgroundReachability],
    }],
  }),
  defineScene({
    id: "before-invite-password",
    title: "Before inviting: the admin has no password of their own yet",
    dials: { password: "desktop" },
    steps: [],
    pages: [{
      name: "before-invite-password",
      path: "/settings/people/before-invite",
      expect: "You need a password before you invite someone.",
      expectedConsole: [missingBackgroundReachability],
    }],
  }),

  // Joining from an invitation
  defineScene({
    id: "accept-intro",
    title: "Joining: the invitation's first page, opened signed out",
    steps: [admin, invite("maya", "Maya Rivera")],
    pages: [{ name: "intro", path: inviteLink("maya"), signedOut: true, expect: "Your own private copy of your data from the services you use.", also: ["Who can see your data"] }],
  }),
  defineScene({
    id: "accept-intro-open",
    title: "Joining: the invitation's first page with what the privacy words mean opened",
    steps: [admin, invite("maya", "Maya Rivera")],
    pages: [{
      name: "intro-open",
      path: inviteLink("maya"),
      signedOut: true,
      actions: [{ name: "What that means", role: "button" }],
      expect: "The sign-in service you use to get in could also get at what is stored here.",
      also: ["It can unlock the sign-ins saved for everyone’s data sources here."],
    }],
  }),
  defineScene({
    id: "accept-method",
    title: "Joining: choose how to sign in, with a sign-in service on",
    steps: [admin, serviceOn([]), invite("maya", "Maya Rivera")],
    pages: [{
      name: "method", path: inviteLink("maya"),
      signedOut: true,
      actions: [{ role: "button", name: "Continue" }],
      expect: "How do you want to sign in?",
      also: [`Continue with ${SERVICE.label}`],
    }],
  }),
  defineScene({
    id: "accept-password",
    title: "Joining: set a password",
    steps: [admin, invite("maya", "Maya Rivera")],
    pages: [{
      name: "password", path: inviteLink("maya"),
      signedOut: true,
      // No sign-in service is set up in this world, so Continue goes straight to the password step.
      actions: [{ role: "button", name: "Continue" }],
      expect: "Set a password",
    }],
  }),
  defineScene({
    id: "accept-recovery",
    title: "Joining: the recovery code after joining with a password",
    steps: [admin, invite("maya", "Maya Rivera")],
    pages: [{
      name: "recovery", path: inviteLink("maya"),
      practiceRecoveryCode: true,
      signedOut: true,
      actions: [
        // No sign-in service is set up in this world, so Continue goes straight to the password step.
        { role: "button", name: "Continue" },
        { fill: "Sign-in name", text: "maya" },
        { fill: "Password", text: MAYA_PASSWORD },
      ],
      press: "Continue",
      // Continue is greyed until the code is saved, and says so above itself.
      also: [PRACTICE_RECOVERY_CODE, "Tick “I saved it” first."],
      expect: "Save your recovery code",
    }],
  }),
  defineScene({
    id: "accept-other-person",
    title: "Joining: the admin opens Maya's invitation while signed in",
    steps: [admin, invite("maya", "Maya Rivera")],
    pages: [{ name: "other-person", path: inviteLink("maya"), expect: "Sign out to accept this invite." }],
  }),
  defineScene({
    id: "accept-invalid",
    title: "Joining: an invitation that expired, and one already used",
    steps: [admin, invite("maya", "Maya Rivera"), invite("jo", "Jo Park"), join("jo", "jo", JO_PASSWORD), { clock: "+8d" }],
    pages: [
      { path: inviteLink("maya"), name: "expired", signedOut: true, expect: "Ask the person who invited you for a new one.", heading: "This invite can’t be used any more" },
      { path: inviteLink("jo"), name: "used", signedOut: true, expect: "Ask the person who invited you for a new one.", heading: "This invite can’t be used any more" },
    ],
  }),
  defineScene({
    id: "accept-provider",
    title: "Joining through the sign-in service: confirm joining as the service's person",
    notReached: `The 'Join as' page comes back from the sign-in service: ${NO_SERVICE_STAND_IN}. Shown: the step before, with the service's button.`,
    steps: [admin, serviceOn([]), invite("maya", "Maya Rivera")],
    pages: [{ name: "provider", path: inviteLink("maya"), signedOut: true, actions: [{ role: "button", name: "Continue" }], expect: `Continue with ${SERVICE.label}` }],
  }),
  defineScene({
    id: "accept-provider-joined",
    title: "Joining through the sign-in service: that sign-in already joined",
    notReached: `The page comes back from the sign-in service: ${NO_SERVICE_STAND_IN}. Shown: the step before, with the service's button.`,
    steps: [admin, serviceOn([]), invite("jo", "Jo Park")],
    pages: [{ name: "provider-joined", path: inviteLink("jo"), signedOut: true, actions: [{ role: "button", name: "Continue" }], expect: `Continue with ${SERVICE.label}` }],
  }),
  defineScene({
    id: "accept-home",
    title: "Joining: the invited person's first Home",
    steps: [admin, invite("maya", "Maya Rivera"), join("maya", "maya", MAYA_PASSWORD)],
    pages: [{ path: "/", signedInAs: "maya", expect: "Set up DataConnect" }],
  }),

  // Signing in
  defineScene({
    id: "signin-single",
    title: "Sign in: only one person on this server",
    steps: [],
    pages: [{ path: "/owner/login", signedOut: true, expect: "Use your password to continue." }],
  }),
  defineScene({
    id: "signin-several",
    title: "Sign in: several people on this server",
    steps: household,
    pages: [{ path: "/owner/login", signedOut: true, expect: "Sign-in name", also: ["Password", "Need an invite? Ask an admin."], absent: ["person who manages", "whoever installed"] }],
  }),
  defineScene({
    id: "signin-away",
    title: "Sign in: several people, away from the computer DataConnect runs on",
    notReached:
      "The away-from-this-computer words ('Help signing in') are only in data-connect #1168 and #1344; on integration this page is the same as signin-several.",
    steps: household,
    pages: [{ path: "/owner/login", signedOut: true, expect: "Sign-in name" }],
  }),
  defineScene({
    id: "signin-provider",
    title: "Sign in: a sign-in service is on",
    steps: [...household, serviceOn(["jo", "maya"])],
    pages: [{ path: "/owner/login", signedOut: true, expect: `Continue with ${SERVICE.label}` }],
  }),
  defineScene({
    id: "no-dataconnect",
    title: "Sign in through the service by someone with no invitation",
    notReached: `The service must answer for a person with no invitation: ${NO_SERVICE_STAND_IN}. Shown: the sign-in page with the service's button.`,
    steps: [admin, serviceOn([])],
    pages: [{ path: "/owner/login", signedOut: true, expect: `Continue with ${SERVICE.label}` }],
  }),
  defineScene({
    id: "recover-password",
    title: "Forgot password: choose a new one with the recovery code",
    steps: household,
    pages: [{ path: "/owner/recover", signedOut: true, expect: "Enter your recovery code and choose a new password.", also: ["Use your recovery code", "Ask an admin"], absent: ["person who manages", "whoever installed"] }],
  }),

  // How people sign in (the sign-in service)
  defineScene({
    id: "provider-empty",
    title: "How people sign in: no sign-in service yet",
    steps: [steam("a", steamRun(2)), admin],
    pages: [{
      path: "/settings/how-people-sign-in",
      heading: "How people sign in",
      expect: "Sign-in service address",
      also: ["Set one in Remote access.", "as “Continue with the name you type”."],
      absent: ["Set one first.", "<name>"],
    }],
  }),
  defineScene({
    id: "provider-tested",
    title: "How people sign in: the test sign-in passed",
    steps: [
      steam("a", steamRun(2)),
      admin,
      {
        store: "a passed test sign-in",
        why: `A test sign-in needs the service to answer: ${NO_SERVICE_STAND_IN}. The test is tied to the admin's own session.`,
        sql: [
          `INSERT INTO people_oidc_config(slot, revision, issuer, client_id, label, tested_person_id, tested_oidc_subject, tested_session_id_hash, tested_until)
            SELECT 'draft', 'scene-draft-1', '${SERVICE.issuer}', 'dataconnect', '${SERVICE.label}', p.person_id, 'hearth-sam',
              (SELECT s.id_hash FROM owner_sessions s WHERE s.subject_id = p.subject_id AND s.revoked_at IS NULL ORDER BY s.created_at DESC LIMIT 1),
              4102444800000
            FROM people p WHERE p.sign_in_name = 'sam'`,
        ],
      },
    ],
    pages: [{ path: "/settings/how-people-sign-in", expect: "Test sign-in passed." }],
  }),
  defineScene({
    id: "provider-failed",
    title: "How people sign in: the test sign-in failed because the service's address did not answer",
    steps: [steam("a", steamRun(2)), admin],
    pages: [{
      path: "/settings/how-people-sign-in",
      actions: [
        { fill: "Sign-in service address", text: "https://sign-in.hearth.invalid" },
        { fill: "Client ID", text: "dataconnect" },
        { fill: "Client secret", text: "scene-app-secret-0001" },
        { fill: "Name on the button", text: SERVICE.label },
        { role: "button", name: "Test sign-in" },
        { fill: "Current password", text: "{password}" },
      ],
      press: "Continue",
      expect: "The sign-in service’s address didn’t answer.",
    }],
  }),
  defineScene({
    id: "provider-address",
    title: "How people sign in: changing the service's address while Jo signs in only through it",
    steps: [...household, serviceOn(["jo"])],
    pages: [{
      path: "/settings/how-people-sign-in",
      actions: [{ open: `Change ${SERVICE.label} settings` }, { fill: "Sign-in service address", text: "https://new-sign-in.hearth.example" }],
      also: [`${SERVICE.label} is on, but this server has no address people can reach it at yet`],
      expect: "Before you change these settings, each of these people needs to add a password or be removed.",
    }],
  }),
  defineScene({
    id: "provider-admission",
    title: "How people sign in: who gets in (only people invited, or a group at the service)",
    steps: [steam("a", steamRun(2)), admin, serviceOn([])],
    pages: [{ path: "/settings/how-people-sign-in", expect: "Who can join", also: ["Only people I invite", "People in a group at Hearth Sign-in"] }],
  }),

  // Settings
  defineScene({
    id: "privacy",
    title: "Privacy, for an invited person",
    steps: [admin, invite("maya", "Maya Rivera"), join("maya", "maya", MAYA_PASSWORD)],
    pages: [{ path: "/privacy", signedInAs: "maya", heading: "Privacy", expect: "Privacy" }],
  }),
  defineScene({
    id: "my-signin",
    title: "My sign-in, for an invited person",
    steps: [admin, invite("maya", "Maya Rivera"), join("maya", "maya", MAYA_PASSWORD)],
    pages: [{ path: "/settings/password-and-sign-in", signedInAs: "maya", heading: "My sign-in", expect: "Shown in your account menu, to the people here, and on invitations you send." }],
  }),
  defineScene({
    id: "remote-access-admin",
    title: "Remote access, for the admin of a household",
    steps: household,
    pages: [{ path: "/settings/remote-access", heading: "Remote access", expect: "Remote access", expectedConsole: [missingBackgroundReachability] }],
  }),

  // Pausing and removing a person
  defineScene({
    id: "pause-person",
    title: "Pause a person: the question, then the person paused",
    steps: household,
    pages: [
      {
        path: people,
        name: "confirm",
        actions: [{ role: "button", name: "More actions for Maya Rivera" }, { role: "menuitem", name: "Pause" }],
        expect: "Pause Maya Rivera?",
      },
      {
        // The same press the person makes: open the question for Maya, then confirm it. Only Maya is paused afterwards.
        path: people,
        name: "paused",
        changesWorld: true,
        actions: [{ role: "button", name: "More actions for Maya Rivera" }, { role: "menuitem", name: "Pause" }, { role: "button", name: "Pause Maya Rivera" }],
        also: ["Paused", "Let back in"],
        expect: "Let back in",
      },
    ],
  }),
  defineScene({
    id: "remove-person",
    title: "Remove a person: the question, then the person being removed",
    steps: household,
    pages: [
      {
        path: people,
        name: "confirm",
        actions: [{ role: "button", name: "More actions for Maya Rivera" }, { role: "menuitem", name: "Remove" }],
        expect: "Remove Maya Rivera?",
      },
      {
        path: people,
        name: "removed",
        changesWorld: true,
        actions: [{ role: "button", name: "More actions for Maya Rivera" }, { role: "menuitem", name: "Remove" }, { role: "button", name: "Remove Maya Rivera" }],
        also: ["Being removed", "Bring back"],
        expect: "Being removed",
      },
    ],
  }),

  // Menus
  defineScene({
    id: "navigation-person",
    title: "Settings, for an invited person",
    steps: [admin, invite("maya", "Maya Rivera"), join("maya", "maya", MAYA_PASSWORD)],
    pages: [{ path: "/settings", signedInAs: "maya", heading: "Settings", expect: "Settings" }],
  }),
  defineScene({
    id: "navigation-admin",
    title: "Settings, for the admin of a household",
    steps: household,
    pages: [{ path: "/settings", heading: "Settings", expect: "People", expectedConsole: [missingBackgroundReachability] }],
  }),

  // Connecting an app
  defineScene({
    id: "connect-member",
    title: "Connect an app, for an invited person with a password",
    steps: memberWithSource,
    pages: [{ path: "/connect-an-app", signedInAs: "maya", expect: "Connect an app" }],
  }),
  defineScene({
    id: "connect-member-provider",
    title: "Connect an app, for an invited person who signs in only through the sign-in service",
    notReached:
      "The words that name the service's button are only in data-connect #1423; and the person cannot sign in through the service here: " +
      `${NO_SERVICE_STAND_IN}. Shown: the page for Maya signed in with her password while the service is on.`,
    steps: [...memberWithSource, serviceOn(["maya"])],
    pages: [{ path: "/connect-an-app", signedInAs: "maya", expect: "Connect an app" }],
  }),

  // An invited person's own pages
  defineScene({
    id: "source-catalog",
    title: "Add a data source, for an invited person",
    steps: [admin, invite("maya", "Maya Rivera"), join("maya", "maya", MAYA_PASSWORD)],
    pages: [{ path: "/data-sources/add", signedInAs: "maya", expect: "Add a data source" }],
  }),
  defineScene({
    id: "first-records",
    title: "An invited person's first records from their own data source",
    steps: memberWithSource,
    pages: [
      { path: "/connect/status/{conn:m}", name: "first-sync", signedInAs: "maya", expect: "Steam" },
      { path: "/data-sources/{conn:m}", name: "source", signedInAs: "maya", expect: "Steam" },
    ],
  }),
  defineScene({
    id: "today-member",
    title: "Home, for an invited person with their own data source and app",
    steps: memberWithApp,
    pages: [{ path: "/", signedInAs: "maya", expect: "New in your data", heading: "Home" }],
  }),
  defineScene({
    id: "header-long-name",
    title: "The header for an invited person with a long name: the first name, never dots",
    steps: [admin, invite("ada", "Alexandria Konstantinopoulos"), join("ada", "ada", ADA_PASSWORD)],
    pages: [{ path: "/", signedInAs: "ada", expect: "Set up DataConnect" }],
  }),
  defineScene({
    id: "today-admin",
    title: "Home, for the admin of a household",
    steps: household,
    pages: [{ path: "/", expect: "New in your data", heading: "Home" }],
  }),
  defineScene({
    id: "apps-member",
    title: "Apps, for an invited person with one app",
    steps: memberWithApp,
    pages: [{
      path: "/apps", signedInAs: "maya", heading: "Apps", expect: "Practice Assistant",
      also: [
        { in: "Can read your data", text: "Practice Assistant" },
        { in: "Full access", text: "DataConnect console" },
      ],
      heardOnce: ["Practice Assistant", "Can read everything"],
      absent: ["Practice Assistant on this computer"],
    }],
  }),
  defineScene({
    id: "activity-member",
    title: "Activity, for an invited person whose app read their data",
    steps: memberWithApp,
    pages: [{ path: "/activity", signedInAs: "maya", heading: "Activity", expect: "Practice Assistant" }],
  }),
  defineScene({
    id: "explore-member",
    title: "Explore, for an invited person",
    steps: memberWithSource,
    pages: [{ path: "/explore", signedInAs: "maya", expect: "Explore" }],
  }),
  defineScene({
    id: "schedules-member",
    title: "Schedules, for an invited person",
    steps: memberWithSource,
    pages: [{ path: "/schedules", signedInAs: "maya", heading: "Schedules", expect: "Steam" }],
  }),
  defineScene({
    id: "notifications-member",
    title: "Notifications, for an invited person",
    steps: memberWithSource,
    pages: [{ path: "/notifications", signedInAs: "maya", heading: "Notifications", expect: "Notifications" }],
  }),

  // Approving an app
  defineScene({
    id: "approval",
    title: "An app asks Maya to read her own data",
    steps: [
      ...memberWithSource,
      { request: { as: "r", client: "Practice Assistant", review: true, source: "steam", streams: ["owned_games"] } },
    ],
    pages: [{ path: "/apps/approvals/{approval:r}", signedInAs: "maya", expect: "An app wants to read Steam", also: ["Says it is Practice Assistant."] }],
  }),
  defineScene({
    id: "approval-shared",
    title: "The same app request after another person signs in on a shared browser",
    notReached:
      "The 'Approving as' line is only in data-connect #1168. Shown: the approval as Maya, signed in on her own.",
    steps: [
      ...memberWithSource,
      { request: { as: "r", client: "Practice Assistant", review: true, source: "steam", streams: ["owned_games"] } },
    ],
    pages: [{ path: "/apps/approvals/{approval:r}", signedInAs: "maya", expect: "An app wants to read Steam", also: ["Says it is Practice Assistant."] }],
  }),

]
