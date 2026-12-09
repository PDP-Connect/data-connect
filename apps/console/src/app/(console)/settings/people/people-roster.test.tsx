// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";
import { type PeopleRosterModel, peopleRoster } from "./people-model.ts";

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
  assert.ok(document.body.textContent?.includes("6.4 GB"));
  assert.ok(document.body.textContent?.includes("Pocket ID"));
  const jo = [...document.querySelectorAll("li")].find((item) => item.textContent?.includes("Jo Rivera"))?.textContent ?? "";
  assert.ok(jo.includes("jo") && !jo.includes(" · "), "a contact equal to the sign-in name shows once");
  const lines = [...document.querySelectorAll("li")].map((item) => item.textContent ?? "");
  assert.ok(lines.some((line) => line.includes("Maya Rivera") && line.includes("maya@household.invalid")), "the service's email is under the name");
  assert.ok(lines.some((line) => line.includes("Sam Rivera") && line.includes("sam") && !line.includes("@")), "a password person still shows the sign-in name");
  assert.ok(document.body.textContent?.includes("1.2 GB"));
  assert.equal(document.querySelector("h2")?.textContent, "Invitations");
  assert.ok(document.body.textContent?.includes("expires in 7 days"));
  assert.equal(document.querySelectorAll("h1").length, 1);
  assert.ok(document.body.textContent?.includes("Less than 1 MB"));
  assert.ok(document.body.textContent?.includes("Bring back"));
  assert.equal(document.querySelector('button[aria-label="More actions for Sam Rivera"]'), null);
});

test("the Remove step says what stops now and that the data is kept for 7 days", async () => {
  const { confirmationWords } = await import("./people-roster.tsx");
  assert.equal(
    confirmationWords("remove", "Maya Rivera"),
    "Their data sources stop syncing, and their apps and anything else they connected lose access now. Their data here is deleted in 7 days. Until then you can bring them back."
  );
  assert.match(confirmationWords("pause", "Maya Rivera"), /^Maya Rivera can’t sign in, their sources stop syncing/);
});

test("a person whose size is not known yet shows no figure and no waiting word", async () => {
  const { PeopleRoster } = await import("./people-roster.tsx");
  // The server sends null until every one of a person's data sources has been measured.
  const parsed = peopleRoster.parse({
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
        storageBytes: null,
      },
    ],
    invites: [],
  });
  const { document } = new JSDOM(
    renderToStaticMarkup(
      <PeopleRoster
        cancelInvite={async () => ({ ok: true })}
        changePerson={async () => ({ ok: true })}
        inviteAction={<button type="button">Invite someone</button>}
        roster={{ ...parsed, now: 1_000_000 }}
      />
    )
  ).window;
  const row = document.querySelector("li")?.textContent ?? "";
  assert.ok(row.includes("Sam Rivera") && row.includes("sam"), "the row still shows who they are");
  assert.ok(!/calculating|measuring|counting|\bGB\b|\bMB\b|\bB\b/i.test(row), "no size and no waiting word");
  assert.equal([...document.querySelectorAll("li p")].at(-1)?.textContent, "", "the empty cell stays so the columns line up");
});

test("a person with nothing connected shows Nothing stored yet, and no sign-in line is a dash", async () => {
  const { PeopleRoster } = await import("./people-roster.tsx");
  // As the server sends it: a person with no data source stores nothing (0), and has no sign-in name.
  const person = { current: false, canRestore: false, signInContact: null, signInMethod: "Password", role: "person", state: "paused" } as const;
  const roster: PeopleRosterModel = {
    now: 1_000_000,
    people: [{ ...person, id: "empty", name: "Jo Rivera", signInName: null, storageBytes: 0 }],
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
  const row = document.querySelector("li")?.textContent ?? "";
  assert.ok(row.includes("Nothing stored yet"), "a person with nothing connected stores nothing");
  assert.ok(!(document.body.textContent ?? "").includes("—"), "no dash anywhere");
});

test("the list says how each person signs in and their space in units a person reads", async () => {
  const { PeopleRoster } = await import("./people-roster.tsx");
  const rows = [
    ["Nothing", "Password", 0],
    ["Small", "Pocket ID", 556],
    ["One", "Password and Pocket ID", 1_000_000],
    ["Big", "Password", 1_250_000_000],
    ["Unknown", "Password", null],
  ] as const;
  const parsed = peopleRoster.parse({
    people: rows.map(([name, signInMethod, storageBytes]) => ({
      id: name,
      current: false,
      canRestore: false,
      name,
      signInName: name.toLowerCase(),
      signInContact: null,
      signInMethod,
      role: "person",
      state: "active",
      storageBytes,
    })),
    invites: [],
  });
  const { document } = new JSDOM(
    renderToStaticMarkup(
      <PeopleRoster
        cancelInvite={async () => ({ ok: true })}
        changePerson={async () => ({ ok: true })}
        inviteAction={null}
        roster={{ ...parsed, now: 1_000_000 }}
      />
    )
  ).window;
  // The last two lines of each row: how they sign in, then the space they use.
  const cells = [...document.querySelectorAll("li")].map((item) =>
    [...item.querySelectorAll("p")].slice(-2).map((line) => line.textContent)
  );
  assert.deepEqual(cells, [
    ["Signs in with a password", "Nothing stored yet"],
    ["Signs in with Pocket ID", "Less than 1 MB"],
    ["Signs in with a password or Pocket ID", "1.0 MB"],
    ["Signs in with a password", "1.3 GB"],
    ["Signs in with a password", ""],
  ]);
});
