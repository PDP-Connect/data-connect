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
/** The owner, named Sam as in the approved mock, and their sign-in name: the check before a first invitation takes both. An invitation names its sender, so the name has to be there before anyone is invited. */
const admin = { adminDisplayName: "Sam", adminSignInName: "admin" } as const

export const peopleInviteScenes = [
  defineScene({
    id: "invite-pages",
    title: "An invite link: intro, what it means, choose how you'll sign in, unavailable, and the owner opening someone else's link",
    steps: [admin, { invite: { as: "maya", name: "Maya Rivera" } }],
    pages: [
      {
        absent: ["Maya"],
        also: ["Who can see your data", "DataConnect doesn’t show Sam your data, your apps or your activity. Sam runs this server, so Sam could still get at what is stored on it, outside DataConnect.", "This invite expires on"],
        expect: "Sam invited you to DataConnect",
        expectedConsole: refusedOnPurpose,
        name: "accept-intro",
        path: link,
        signedOut: true,
      },
      {
        // This world's recovery kit cannot open the stored data, so the page says nothing more about it.
        absent: ["SQLite", "database key", "open a copy"],
        expect: "Sam keeps the server’s backup key. It can unlock the sign-ins saved for everyone’s data sources here.",
        expectedConsole: refusedOnPurpose,
        name: "accept-intro-open",
        actions: [{ name: "What that means", role: "button" }],
        path: link,
        signedOut: true,
      },
      {
        actions: [{ name: "Continue", role: "button" }],
        also: ["Name", "Sign-in name", "You’ll type this to sign in.", "At least 15 characters.", "Show"],
        expect: "Set a password",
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
        expect: "Sign out to accept this invite.",
        expectedConsole: refusedOnPurpose,
        name: "accept-other-person",
        path: link,
      },
    ],
  }),
  defineScene({
    id: "invite-recovery",
    title: "A person joins by invite and is shown their recovery code once",
    steps: [admin, { invite: { as: "maya", name: "Maya Rivera" } }],
    pages: [
      {
        absent: ["download a copy of your data"],
        acceptInvite: maya,
        also: ["If you lose your password and have no device still signed in, you’ll need this code.", "Save this code now. You won’t see it again.", "Copy", "Download as a file", "I saved it"],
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
    steps: [admin, { invite: { as: "maya", name: "Maya Rivera" } }],
    pages: [
      {
        acceptInvite: { ...maya, landOnHome: true },
        also: ["DataConnect keeps a copy of your own data on this server."],
        absent: ["on a computer you choose"],
        expect: "Set up DataConnect",
        expectedConsole: refusedOnPurpose,
        name: "accept-home",
        path: link,
        signedOut: true,
      },
    ],
  }),
  defineScene({
    id: "invite-home-long-name",
    title: "A person with a long name lands on Home: the name in the top bar stays clear of the menu button (photograph at 360 px)",
    steps: [admin, { invite: { as: "maya", name: "Maximiliano Alejandro Fernández-Villalobos" } }],
    pages: [
      {
        acceptInvite: { ...maya, landOnHome: true },
        expect: "Set up DataConnect",
        expectedConsole: refusedOnPurpose,
        name: "accept-home-long-name",
        path: link,
        signedOut: true,
      },
    ],
  }),
  defineScene({
    id: "signin-several-forgot",
    title: "Sign in once a second person has joined: name, password, and one Forgot password? line",
    steps: [admin, { invite: { as: "maya", name: "Maya Rivera" } }, { accept: { invite: "maya", ...maya } }],
    pages: [
      {
        also: ["Sign-in name", "See the ways back in"],
        absent: ["Help signing in"],
        expect: "Forgot password?",
        name: "signin-several",
        path: "/owner/login",
        signedOut: true,
      },
    ],
  }),
] as const
