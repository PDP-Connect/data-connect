// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The person who is invited. The owner (named Sam here) invites through the real route and the pages
 * are the ones the link opens: each photograph is a browser nobody is signed in on, except the one
 * where the owner opens a link meant for someone else. The sign-in form once several people exist is
 * photographed from a world where a second person has joined.
 */

import { defineScene } from "../scene-types.ts"

const link = "/invite#token={invite:maya}"
/** The browser logs each refused call the page makes on purpose; the page shows what it means. */
const refusedOnPurpose = [
  { match: "status of (400|404|409) \\((Bad Request|Not Found|Conflict)\\) \\[/owner/(invite/preview|provider)", why: "The invite page asks the server whether the link and a sign-in service are usable; a refusal is a state it shows." },
]
// Well formed but never issued: the same answer as a cancelled, used or expired link.
const neverIssued = `/invite#token=${"A".repeat(43)}`
const maya = { password: "a password for Maya on this server", signInName: "maya" }
/** The owner's name in the mock is Sam; no owner route renames a person, so the fixture writes it. */
const ownerIsSam = { store: "owner-name", sql: ["UPDATE people SET name = 'Sam' WHERE is_admin = 1"], why: "The fixture owner is named Sam, as in the approved mock; there is no owner route that renames a person." } as const

export const peopleInviteScenes = [
  defineScene({
    id: "invite-link",
    title: "An invite link: intro, what it means, choose how you'll sign in, unavailable, and the owner opening someone else's link",
    steps: [ownerIsSam, { invite: { as: "maya", name: "Maya Rivera" } }],
    pages: [
      {
        absent: ["Maya"],
        also: ["Who can see your data", "Sam runs this server, so they may be able to get at what it stores.", "This invite expires on"],
        expect: "Sam invited you to DataConnect",
        expectedConsole: refusedOnPurpose,
        name: "accept-intro",
        path: link,
        signedOut: true,
      },
      {
        expect: "On encrypted SQLite, the recovery kit can also include the database key.",
        expectedConsole: refusedOnPurpose,
        name: "accept-intro-open",
        open: "What that means",
        path: link,
        signedOut: true,
      },
      {
        actions: [
          { name: "Continue", role: "button" },
          { name: "Set a password", role: "button" },
        ],
        also: ["Name", "Sign-in name", "You’ll type this to sign in.", "Use at least 15 characters. Common passwords are not allowed.", "Show password"],
        expect: "Choose how you’ll sign in",
        expectedConsole: refusedOnPurpose,
        name: "accept-password",
        path: link,
        signedOut: true,
      },
      {
        expect: "Ask the person who invited you for a new one.",
        expectedConsole: refusedOnPurpose,
        heading: "This invite can’t be used any more",
        name: "accept-invalid",
        path: neverIssued,
        signedOut: true,
      },
      {
        also: ["You’re signed in as Sam", "Back to DataConnect", "Sign out"],
        expect: "This invite is for someone else. Send them the link, or sign out to use it yourself.",
        expectedConsole: refusedOnPurpose,
        name: "accept-other-person",
        path: link,
      },
    ],
  }),
  defineScene({
    id: "invite-recovery",
    title: "A person joins by invite and is shown their recovery code once",
    steps: [ownerIsSam, { invite: { as: "maya", name: "Maya Rivera" } }],
    pages: [
      {
        absent: ["download a copy of your data"],
        acceptInvite: maya,
        also: ["This is the only time this code is shown.", "Copy", "Download as a file", "I saved it"],
        expect: "Save your recovery code",
        expectedConsole: refusedOnPurpose,
        name: "accept-recovery",
        path: link,
        signedOut: true,
      },
    ],
  }),
  defineScene({
    id: "invite-home",
    title: "A person joins by invite, saves the recovery code and lands on their own Home",
    steps: [ownerIsSam, { invite: { as: "maya", name: "Maya Rivera" } }],
    pages: [
      {
        acceptInvite: { ...maya, landOnHome: true },
        expect: "Set up DataConnect",
        expectedConsole: refusedOnPurpose,
        name: "accept-home",
        path: link,
        signedOut: true,
      },
    ],
  }),
  defineScene({
    id: "signin-several",
    title: "Sign in once a second person has joined: name, password, and one Forgot password? line",
    steps: [ownerIsSam, { invite: { as: "maya", joined: maya, name: "Maya Rivera" } }],
    pages: [
      {
        also: ["Sign-in name", "Use your recovery code"],
        absent: ["Help signing in"],
        expect: "Forgot password?",
        name: "signin-several",
        path: "/owner/login",
        signedOut: true,
      },
    ],
  }),
] as const
