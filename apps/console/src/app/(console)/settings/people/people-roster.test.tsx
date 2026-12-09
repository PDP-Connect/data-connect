// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";
import { type PeopleRosterModel, peopleRoster } from "./people-model.ts";

mock.module("next/navigation", { exports: { useRouter: () => ({ refresh: () => undefined }) } });

const base = { canRestore: false, canHelpSignIn: false, current: false, role: "person" as const, signInContact: null, state: "active" as const };

async function renderRoster(roster: PeopleRosterModel) {
  const { PeopleRoster } = await import("./people-roster.tsx");
  const { document } = new JSDOM(
    renderToStaticMarkup(
      <PeopleRoster
        cancelInvite={async () => ({ ok: true })}
        changePerson={async () => ({ ok: true })}
        helpSignIn={async () => ({ ok: false, message: "unused" })}
        inviteOffered
        inviteAction={<button type="button">Invite someone</button>}
        roster={roster}
      />
    )
  ).window;
  return document;
}

test("people roster shows names, 'You', space in words and separate invitation expiry, and no sign-in column", async () => {
  const document = await renderRoster({
    now: 1_000_000,
    people: [
      { ...base, id: "removed", canRestore: true, name: "Jo Rivera", signInName: "jo", signInMethod: "Password", state: "being removed", storageBytes: 512 },
      { ...base, id: "member", name: "Maya Rivera", signInName: "maya", signInMethod: "Pocket ID", storageBytes: 1_200_000_000 },
      { ...base, id: "owner", current: true, role: "admin", name: "Sam Rivera", signInName: "sam", signInMethod: "Password", storageBytes: 6_400_000_000 },
      { ...base, id: "new", name: "Kit Rivera", signInName: null, signInMethod: "Password", storageBytes: 0 },
    ],
    invites: [{ id: "invite", name: "Alex Rivera", expiresAt: 1_000_000 + 7 * 86_400 }],
  });
  const text = document.body.textContent ?? "";
  assert.equal(document.querySelector("h1")?.textContent, "People");
  assert.equal(document.querySelectorAll("h1").length, 1);
  assert.ok(text.includes("6.4 GB") && text.includes("1.2 GB"));
  assert.ok(text.includes("Nothing stored yet"));
  assert.ok(text.includes("Less than 1 MB"));
  assert.ok(!/\b\d+ B\b/.test(text), "no figure is shown in bytes");
  assert.ok(!text.includes("How they sign in") && !text.includes("Pocket ID") && !text.includes("Password"));
  assert.ok(!text.includes("—"), "no row shows a dash");
  assert.equal(document.querySelector("h2")?.textContent, "Invitations");
  assert.ok(text.includes("expires in 7 days"));
  assert.ok(text.includes("Bring back"));
  assert.equal(document.querySelector('button[aria-label="More actions for Sam Rivera"]'), null);
  const youRows = [...document.querySelectorAll("li")].filter((row) => row.textContent?.includes("You"));
  assert.equal(youRows.length, 1);
  assert.ok(youRows[0]?.textContent?.includes("Sam Rivera"));
});

test("a person who signs in through a service shows its contact under the name, once", async () => {
  const document = await renderRoster({
    now: 1,
    people: [
      { ...base, id: "m", name: "Maya Rivera", signInContact: "maya@household.invalid", signInName: null, signInMethod: "Pocket ID", storageBytes: 0 },
      { ...base, id: "j", name: "Jo Rivera", signInContact: "jo", signInName: "jo", signInMethod: "Password", storageBytes: 0 },
    ],
    invites: [],
  });
  const lines = [...document.querySelectorAll("li")].map((item) => item.textContent ?? "");
  assert.ok(lines.some((line) => line.includes("Maya Rivera") && line.includes("maya@household.invalid")), "the service's email is under the name");
  const jo = lines.find((line) => line.includes("Jo Rivera")) ?? "";
  assert.ok(jo.includes("jo") && !jo.includes(" · "), "a contact equal to the sign-in name shows once");
});

test("a sign-in service link waiting for its next sign-in shows the mark beside the email; a proven link does not", async () => {
  const document = await renderRoster({
    now: 1,
    people: [
      { ...base, id: "w", name: "Jordan Okafor", signInContact: "jordan@household.invalid", signInName: null, signInMethod: "Pocket ID (waiting for their next sign-in)", storageBytes: 0 },
      { ...base, id: "p", name: "Maya Rivera", signInContact: "maya@household.invalid", signInName: null, signInMethod: "Pocket ID", storageBytes: 0 },
    ],
    invites: [],
  });
  // The paragraph that carries the email: the mark, when there is one, is on that same line.
  const signIn = (email: string) => [...document.querySelectorAll("li p")].find((p) => p.textContent?.includes(email))?.textContent ?? "";
  assert.equal(signIn("jordan@household.invalid"), "jordan@household.invalid (waiting for their next sign-in)", "the mark is on the email's own line");
  assert.equal(signIn("maya@household.invalid"), "maya@household.invalid", "a proven link shows the email alone");
});

test("the space figure carries its label for a phone", async () => {
  const document = await renderRoster({
    now: 1,
    people: [{ ...base, id: "a", current: true, role: "admin", name: "Sam Rivera", signInName: "sam", signInMethod: "Password", storageBytes: 1_200_000_000 }],
    invites: [],
  });
  assert.ok(document.body.textContent?.includes("Space used: 1.2 GB"));
});

test("people are listed as the admin, then active people, then paused people, then people being removed", async () => {
  const document = await renderRoster({
    now: 1,
    people: [
      { ...base, id: "p1", name: "Paused One", signInName: "p1", signInMethod: "Password", state: "paused", canRestore: true, storageBytes: 0 },
      { ...base, id: "a1", name: "Active One", signInName: "a1", signInMethod: "Password", storageBytes: 0 },
      { ...base, id: "r1", name: "Leaving One", signInName: "r1", signInMethod: "Password", state: "being removed", canRestore: true, storageBytes: 0 },
      { ...base, id: "ad", current: true, role: "admin", name: "Ada Lead", signInName: "ad", signInMethod: "Password", storageBytes: 0 },
      { ...base, id: "a2", name: "Active Two", signInName: "a2", signInMethod: "Password", storageBytes: 0 },
    ],
    invites: [],
  });
  const known = ["Ada Lead", "Active One", "Active Two", "Paused One", "Leaving One"];
  const names = [...document.querySelectorAll("li")].map((li) => known.find((name) => li.textContent?.includes(name)));
  assert.deepEqual(names, ["Ada Lead", "Active One", "Active Two", "Paused One", "Leaving One"]);
});

test("a paused person has one visible action, Let back in, and Remove only in the menu", async () => {
  const document = await renderRoster({
    now: 1,
    people: [
      { ...base, id: "ad", current: true, role: "admin", name: "Sam Rivera", signInName: "sam", signInMethod: "Password", storageBytes: 0 },
      { ...base, id: "p", name: "Pat Lee", signInName: "pat", signInMethod: "Password", state: "paused", canRestore: true, storageBytes: 0 },
    ],
    invites: [],
  });
  const row = [...document.querySelectorAll("li")].find((li) => li.textContent?.includes("Pat Lee"));
  const labels = [...(row?.querySelectorAll("button") ?? [])].map((button) => button.getAttribute("aria-label") ?? button.textContent);
  assert.deepEqual(labels, ["Let back in", "More actions for Pat Lee"]);
});

test("with only the admin here the page makes the promise and offers one Invite someone", async () => {
  const document = await renderRoster({
    now: 1,
    people: [{ ...base, id: "ad", current: true, role: "admin", name: "Sam Rivera", signInName: "sam", signInMethod: "Password", storageBytes: 0 }],
    invites: [],
  });
  assert.ok(
    document.body.textContent?.includes(
      "Invite someone to keep their own data here. You can’t see theirs and they can’t see yours in DataConnect."
    )
  );
  assert.equal([...document.querySelectorAll("button")].filter((b) => b.textContent === "Invite someone").length, 1);
});

test("the Remove step says what stops now and that the data is kept for 7 days", async () => {
  const { confirmationWords } = await import("./people-roster.tsx");
  assert.equal(
    confirmationWords("remove", "Maya Rivera"),
    "Their data sources stop syncing, and their apps and anything else they connected lose access now. Their data here is deleted in 7 days. Until then you can bring them back."
  );
  assert.match(confirmationWords("pause", "Maya Rivera"), /^Maya Rivera can’t sign in, their sources stop syncing/);
});

test("a person who joined through the service by the rule says so, and says when their groups stopped matching", async () => {
  const { PeopleRoster } = await import("./people-roster.tsx");
  const base = {
    current: false,
    canRestore: false,
    canHelpSignIn: false,
    signInName: null,
    signInMethod: "Hearth",
    role: "person" as const,
    state: "active" as const,
    storageBytes: 0,
  };
  const roster: PeopleRosterModel = {
    now: 1_000_000,
    people: [
      { ...base, id: "maya", name: "Maya Rivera", signInContact: "maya@example.test", signInService: "Hearth", joinedThroughService: "2026-12-08T12:00:00.000Z", noLongerIn: null },
      {
        ...base,
        id: "alex",
        name: "Alex Kim",
        signInContact: "alex",
        signInService: "Hearth",
        joinedThroughService: "2026-12-01T12:00:00.000Z",
        noLongerIn: { groups: ["family"], since: "2026-12-08T12:00:00.000Z" },
      },
      { ...base, id: "invited", name: "Jo Rivera", signInContact: "jo", signInService: "Hearth", joinedThroughService: null, noLongerIn: null },
    ],
    invites: [],
  };
  const { document } = new JSDOM(
    renderToStaticMarkup(
      <PeopleRoster
        cancelInvite={async () => ({ ok: true })}
        changePerson={async () => ({ ok: true })}
        helpSignIn={async () => ({ ok: false, message: "unused" })}
        inviteOffered
        inviteAction={<button type="button">Invite someone</button>}
        roster={roster}
      />
    )
  ).window;
  const row = (name: string) => [...document.querySelectorAll("li")].find((item) => item.textContent?.includes(name))?.textContent ?? "";
  assert.match(row("Maya Rivera"), /Joined through Hearth on Dec 8, 2026/u);
  assert.doesNotMatch(row("Maya Rivera"), /No longer in/u);
  assert.match(row("Alex Kim"), /Joined through Hearth on Dec 1, 2026/u);
  assert.match(row("Alex Kim"), /No longer in family \(as of Dec 8, 2026\)/u);
  assert.doesNotMatch(row("Jo Rivera"), /Joined through/u, "an invited person did not join by the rule");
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
        canHelpSignIn: false,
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
        helpSignIn={async () => ({ ok: false, message: "unused" })}
        inviteOffered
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
  const person = { current: false, canRestore: false, canHelpSignIn: false, signInContact: null, signInMethod: "Password", role: "person", state: "paused" } as const;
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
        helpSignIn={async () => ({ ok: false, message: "unused" })}
        inviteAction={null}
        inviteOffered={false}
        roster={roster}
      />
    )
  ).window;
  const row = document.querySelector("li")?.textContent ?? "";
  assert.ok(row.includes("Nothing stored yet"), "a person with nothing connected stores nothing");
  assert.ok(!(document.body.textContent ?? "").includes("—"), "no dash anywhere");
});

test("the list shows space in units a person reads, through the one rule People and Storage share", async () => {
  const rows = [
    ["Nothing", 0],
    ["Small", 556],
    ["One", 1_000_000],
    ["Big", 1_250_000_000],
    ["Unknown", null],
  ] as const;
  const document = await renderRoster({
    now: 1,
    people: rows.map(([name, storageBytes]) => ({ ...base, id: name, name, signInName: name.toLowerCase(), signInMethod: "Password", storageBytes })),
    invites: [],
  });
  // The space cell is the row's own paragraph. A figure carries its phone label; the empty figure stands alone.
  const cells = [...document.querySelectorAll("li")].map((item) => item.querySelector(":scope > p")?.textContent);
  assert.deepEqual(cells, [
    "Nothing stored yet",
    "Space used: Less than 1 MB",
    "Space used: 1.0 MB",
    "Space used: 1.3 GB",
    "",
  ]);
});
