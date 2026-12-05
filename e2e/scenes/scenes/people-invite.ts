// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The person who is invited. The owner invites through the real route and the pages are the ones the
 * link opens: each photograph is a browser nobody is signed in on, except the one where the owner
 * opens their own link. The sign-in form once several people exist is photographed from a world
 * where a second person has joined.
 */

import { defineScene } from "../scene-types.ts"

const link = "/invite#token={invite:maya}"
/** The browser logs each refused call the page makes on purpose; the page shows what it means. */
const refusedOnPurpose = [
  { match: "status of (400|404|409) \\((Bad Request|Not Found|Conflict)\\) \\[/owner/(invite/preview|provider)", why: "The invite page asks the server whether the link and a sign-in service are usable; a refusal is a state it shows." },
]
// Well formed but never issued: the same answer as a cancelled, used or expired link.
const neverIssued = `/invite#token=${"A".repeat(43)}`

export const peopleInviteScenes = [
  defineScene({
    id: "invite-link",
    title: "An invite link: intro, what it means, set a password, unavailable, and the owner opening their own link",
    steps: [{ invite: { as: "maya", name: "Maya Rivera" } }],
    pages: [
      { expect: "invited you to DataConnect.", name: "accept-intro", path: link, signedOut: true,
        expectedConsole: refusedOnPurpose, also: ["Who can see your data", "may be able to get at what it stores."], absent: ["Maya"] },
      {
        expect: "keeps the server backup key.",
        name: "accept-intro-open",
        open: "What that means",
        path: link,
        signedOut: true,
        expectedConsole: refusedOnPurpose,
      },
      {
        actions: [
          { name: "Continue", role: "button" },
          { name: "Set a password", role: "button" },
        ],
        also: ["Name", "Sign-in name", "You’ll type this to sign in."],
        expect: "Password",
        name: "accept-password",
        path: link,
        signedOut: true,
        expectedConsole: refusedOnPurpose,
      },
      { expect: "Ask the person who invited you for a new one.", heading: "This invite can’t be used any more.", name: "accept-invalid", path: neverIssued, signedOut: true, expectedConsole: refusedOnPurpose },
      { expect: "Sign out to accept this invite.", name: "accept-other-person", path: link, also: ["You’re signed in as"], expectedConsole: refusedOnPurpose },
    ],
  }),
  defineScene({
    id: "invite-recovery",
    title: "A person joins by invite and is shown their recovery code once",
    steps: [{ invite: { as: "maya", name: "Maya Rivera" } }],
    pages: [
      {
        acceptInvite: { password: "a password for Maya on this server", signInName: "maya" },
        also: ["You can download a copy of your data any time from Settings.", "I saved it"],
        expect: "Save your recovery code",
        name: "accept-recovery",
        path: link,
        signedOut: true,
        expectedConsole: refusedOnPurpose,
      },
    ],
  }),
  defineScene({
    id: "signin-several",
    title: "Sign in once a second person has joined: name, password, forgot link and the help disclosure",
    steps: [{ invite: { as: "maya", joined: { password: "a password for Maya on this server", signInName: "maya" }, name: "Maya Rivera" } }],
    pages: [
      { also: ["Sign-in name", "Forgot password?"], expect: "Help signing in", name: "signin-several", path: "/owner/login", signedOut: true },
      {
        expect: "Need an invite? Ask them too.",
        name: "signin-several-help",
        open: "Help signing in",
        path: "/owner/login",
        signedOut: true,
        expectedConsole: refusedOnPurpose,
      },
    ],
  }),
] as const
