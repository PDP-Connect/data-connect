// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import { personStoredBytes } from "pdpp-reference-implementation/people-storage";
import { renderToStaticMarkup } from "react-dom/server";
import type { PeopleRosterModel } from "./people-model.ts";

mock.module("next/navigation", { exports: { useRouter: () => ({ refresh: () => undefined }) } });

test("people roster renders identity, sign-in method, space and separate invitation expiry", async () => {
  const { PeopleRoster } = await import("./people-roster.tsx");
  const roster: PeopleRosterModel = {
    now: 1_000_000,
    people: [
      {
        id: "owner",
        current: true,
        canRestore: false,
        name: "Sam Rivera",
        signInName: "sam",
        signInContact: null,
        signInMethod: "Password",
        role: "admin",
        state: "active",
        storageBytes: 6_400_000_000,
      },
      {
        id: "member",
        current: false,
        canRestore: false,
        name: "Maya Rivera",
        signInName: null,
        signInContact: "maya@household.invalid",
        signInMethod: "Pocket ID",
        role: "person",
        state: "active",
        storageBytes: 1_200_000_000,
      },
      {
        id: "removed",
        current: false,
        canRestore: true,
        name: "Jo Rivera",
        signInName: "jo",
        signInContact: "jo",
        signInMethod: "Password",
        role: "person",
        state: "being removed",
        storageBytes: 512,
      },
    ],
    invites: [{ id: "invite", name: "Alex Rivera", expiresAt: 1_000_000 + 7 * 86_400 }],
  };
  const { document } = new JSDOM(
    renderToStaticMarkup(
      <PeopleRoster
        cancelInvite={async () => ({ ok: true })}
        changePerson={async () => ({ ok: true })}
        inviteAction={<button type="button">Invite someone</button>}
        roster={roster}
      />
    )
  ).window;
  assert.equal(document.querySelector("h1")?.textContent, "People");
  assert.ok(document.body.textContent?.includes("6.40 GB"));
  assert.ok(document.body.textContent?.includes("Pocket ID"));
  const jo = [...document.querySelectorAll("li")].find((item) => item.textContent?.includes("Jo Rivera"))?.textContent ?? "";
  assert.ok(jo.includes("jo") && !jo.includes(" · "), "a contact equal to the sign-in name shows once");
  const lines = [...document.querySelectorAll("li")].map((item) => item.textContent ?? "");
  assert.ok(lines.some((line) => line.includes("Maya Rivera") && line.includes("maya@household.invalid")), "the service's email is under the name");
  assert.ok(lines.some((line) => line.includes("Sam Rivera") && line.includes("sam") && !line.includes("@")), "a password person still shows the sign-in name");
  assert.ok(document.body.textContent?.includes("1.20 GB"));
  assert.equal(document.querySelector("h2")?.textContent, "Invitations");
  assert.ok(document.body.textContent?.includes("expires in 7 days"));
  assert.equal(document.querySelectorAll("h1").length, 1);
  assert.ok(document.body.textContent?.includes("512 B"));
  assert.ok(document.body.textContent?.includes("Bring back"));
  assert.equal(document.querySelector('button[aria-label="More actions for Sam Rivera"]'), null);
});

test("a size never worked out says so in words, and no line is a dash", async () => {
  const { PeopleRoster } = await import("./people-roster.tsx");
  // The server's own rule: one person's data sources were never all measured, the other has none.
  const totals = new Map<string, number | null>([["subject-measuring", null]]);
  const person = { current: false, canRestore: false, signInContact: null, signInMethod: "Password", role: "person", state: "active" } as const;
  const roster: PeopleRosterModel = {
    now: 1_000_000,
    people: [
      { ...person, id: "measuring", name: "Maya Rivera", signInName: "maya", storageBytes: personStoredBytes(totals, "subject-measuring") },
      { ...person, id: "empty", name: "Jo Rivera", signInName: null, state: "paused", storageBytes: personStoredBytes(totals, "subject-empty") },
    ],
    invites: [],
  };
  const { document } = new JSDOM(
    renderToStaticMarkup(
      <PeopleRoster
        cancelInvite={async () => ({ ok: true })}
        changePerson={async () => ({ ok: true })}
        inviteAction={null}
        roster={roster}
      />
    )
  ).window;
  const rows = [...document.querySelectorAll("li")].map((item) => item.textContent ?? "");
  assert.ok(rows[0]?.includes("Working out the size"), rows[0]);
  assert.ok(rows[1]?.includes("0 B"), "a person with nothing connected stores nothing");
  const text = document.body.textContent ?? "";
  assert.ok(!text.includes("—"), "no dash anywhere");
  assert.ok(!text.includes("Calculating"));
});
