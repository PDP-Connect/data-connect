// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { NO_WAY_IN } from "pdpp-reference-implementation/sign-in-service-words";
import { type PeopleRosterModel, peopleRoster } from "./people-model.ts";
import { PersonDateProvider, type PersonDateSettings } from "../../history/person-date-context.tsx";

mock.module("next/navigation", { exports: { usePathname: () => "/settings/people", useRouter: () => ({ refresh: () => undefined }) } });

const base = { canRestore: false, canHelpSignIn: false, current: false, role: "person" as const, signInContact: null, state: "active" as const };

async function renderRoster(roster: PeopleRosterModel, settings: PersonDateSettings = { language: "en-US", zone: 0 }) {
  const { PeopleRoster } = await import("./people-roster.tsx");
  const { document } = new JSDOM(
    renderToStaticMarkup(
      <PersonDateProvider settings={settings}>
        <PeopleRoster
          cancelInvite={async () => ({ ok: true })}
          changePerson={async () => ({ ok: true })}
          helpSignIn={async () => ({ ok: false, message: "unused" })}
          inviteOffered
          inviteAction={<button type="button">Invite someone</button>}
          roster={roster}
        />
      </PersonDateProvider>
    )
  ).window;
  return document;
}

test("people roster shows names, 'You', space in words and separate invitation expiry, and on a password-only server no sign-in method", async () => {
  // #1153: where a password is the only way in, no row says how its person signs in.
  const password = { password: true, service: null };
  const document = await renderRoster({
    now: 1_000_000,
    activeSignInService: null,
    people: [
      { ...base, id: "removed", canRestore: true, name: "Jo Rivera", signInName: "jo", signInMethod: "Password", signInWays: password, state: "being removed", storageBytes: 512 },
      { ...base, id: "member", name: "Maya Rivera", signInName: "maya", signInMethod: "Password", signInWays: password, storageBytes: 1_200_000_000 },
      { ...base, id: "owner", current: true, role: "admin", name: "Sam Rivera", signInName: "sam", signInMethod: "Password", signInWays: password, storageBytes: 6_400_000_000 },
      { ...base, id: "new", name: "Kit Rivera", signInName: null, signInMethod: "Password", signInWays: password, storageBytes: 0 },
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
  assert.ok(!text.includes("How they sign in") && !text.includes("Signs in") && !/password/iu.test(text), "no row has a method line");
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

test("on a server with a sign-in service every row says how its person signs in, in one of five sentences", async () => {
  const document = await renderRoster({
    now: 1,
    activeSignInService: "Pocket ID",
    people: [
      { ...base, id: "pw", name: "Kit Rivera", signInName: "kit", signInMethod: "Password", signInWays: { password: true, service: null }, storageBytes: 0 },
      { ...base, id: "sv", name: "Maya Rivera", signInContact: "maya@household.invalid", signInName: null, signInMethod: "Pocket ID", signInWays: { password: false, service: "proven" }, storageBytes: 0 },
      { ...base, id: "both", name: "Sam Rivera", signInContact: "sam@household.invalid", signInName: "sam", signInMethod: "Password and Pocket ID", signInWays: { password: true, service: "proven" }, storageBytes: 0 },
      { ...base, id: "wait", name: "Jordan Okafor", signInContact: "jordan@household.invalid", signInName: null, signInMethod: "Pocket ID (waiting for their next sign-in)", signInWays: { password: false, service: "waiting" }, storageBytes: 1_200_000_000 },
      { ...base, id: "pwwait", name: "Ada Lee", signInContact: "ada@household.invalid", signInName: "ada", signInMethod: "Password and Pocket ID (waiting for their next sign-in)", signInWays: { password: true, service: "waiting" }, storageBytes: 0 },
    ],
    invites: [],
  });
  const row = (name: string) => [...document.querySelectorAll("li")].find((li) => li.textContent?.includes(name));
  // The method line: the paragraph in the person's own row that says how they sign in. (Class names are stubbed here.)
  const lines = (name: string) => [...(row(name)?.querySelectorAll("p") ?? [])].map((p) => p.textContent ?? "");
  const method = (name: string) => {
    const said = lines(name).filter((line) => line.startsWith("Signs in with"));
    assert.equal(said.length, 1, `${name} has one method line`);
    return said[0];
  };
  assert.equal(method("Kit Rivera"), "Signs in with a password");
  assert.equal(method("Maya Rivera"), "Signs in with Pocket ID");
  assert.equal(method("Sam Rivera"), "Signs in with a password or Pocket ID");
  assert.equal(method("Jordan Okafor"), "Signs in with Pocket ID (waiting for their next sign-in)");
  assert.equal(method("Ada Lee"), "Signs in with a password (Pocket ID waiting for their next sign-in)");
  // The waiting words live in the method line and nowhere else: not beside the email.
  for (const name of ["Jordan Okafor", "Ada Lee"]) {
    assert.equal(row(name)?.textContent?.split("waiting for their next sign-in").length, 2, `${name}: the waiting words appear once`);
  }
  const email = [...document.querySelectorAll("li p")].find((p) => p.textContent?.includes("jordan@household.invalid"));
  assert.equal(email?.textContent, "jordan@household.invalid", "the email's line carries the email alone");
  // The size is its own item, never inside the sentence.
  assert.ok(!method("Jordan Okafor")?.includes("GB"));
  assert.ok(lines("Jordan Okafor").includes("Space used: 1.2 GB"), "the size is a line of its own");
  // Nothing stored reads alone, with no "Space used" label.
  assert.ok(lines("Kit Rivera").includes("Nothing stored yet"));
  assert.ok(!row("Kit Rivera")?.textContent?.includes("Space used"), "no label before nothing stored");
});

test("on a server with a sign-in service a person left with no way in is told so, not left blank", async () => {
  // Taken out after signing in only through an earlier setup of the service: no password and no link to the one on now.
  const document = await renderRoster({
    now: 1,
    activeSignInService: "Pocket ID",
    people: [{ ...base, id: "out", name: "Maya Rivera", state: "being removed", signInName: null, signInMethod: "Pocket ID", signInWays: { password: false, service: null }, storageBytes: 0 }],
    invites: [],
  });
  const row = [...document.querySelectorAll("li")].find((li) => li.textContent?.includes("Maya Rivera"));
  const said = [...(row?.querySelectorAll("p") ?? [])].map((p) => p.textContent ?? "").filter((line) => line === NO_WAY_IN || line.startsWith("Signs in"));
  assert.deepEqual(said, [NO_WAY_IN]);
});

test("removed rows show the scheduled date in the reader's zone and why Bring back is or is not offered", async () => {
  // The same instant is Dec 8 west of UTC, but Dec 9 east of UTC.
  const deletesAt = Date.parse("2026-12-09T00:30:00Z") / 1000;
  const expiredAt = Date.parse("2026-12-01T00:30:00Z") / 1000;
  const parsed = peopleRoster.parse({
    activeSignInService: null,
    people: [
      { ...base, id: "blocked", name: "Former service member", state: "being removed", cantRestoreReason: "no_way_in", deletesAt, restoreDeadlinePassed: false, signInName: null, signInMethod: "Unavailable", signInWays: { password: false, service: null }, storageBytes: 0 },
      { ...base, id: "restorable", name: "Password member", state: "being removed", canRestore: true, deletesAt, restoreDeadlinePassed: false, signInName: "restorable", signInMethod: "Password", signInWays: { password: true, service: null }, storageBytes: 0 },
      { ...base, id: "expired", name: "Expired removal", state: "being removed", deletesAt: expiredAt, restoreDeadlinePassed: true, signInName: null, signInMethod: "Unavailable", signInWays: { password: false, service: null }, storageBytes: 0 },
    ],
    invites: [],
  });
  // The deadline flag, not the page clock used for formatting, decides whether to show a date.
  const roster = { ...parsed, now: Date.parse("2026-11-29T12:00:00Z") / 1000 };
  for (const [settings, date] of [
    [{ language: "en-US", zone: "America/Los_Angeles" }, "Dec 8"],
    [{ language: "en-GB", zone: "Asia/Tokyo" }, "9 Dec"],
  ] as const) {
    const document = await renderRoster(roster, settings);
    const row = (name: string) => [...document.querySelectorAll("li")].find((li) => li.textContent?.includes(name));
    const blocked = row("Former service member");
    assert.ok(blocked);
    const method = [...blocked.querySelectorAll("p")].find((line) => line.textContent === "No way to sign in");
    assert.equal(method?.nextElementSibling?.textContent?.replaceAll("\u00a0", " "), `Their data here is deleted on ${date}. Can’t be brought back: they would have no way to sign in.`);
    assert.equal([...blocked.querySelectorAll("p")].filter((line) => line.textContent?.includes("Can’t be brought back")).length, 1);
    assert.equal(blocked.querySelector("button"), null);
    const ready = row("Password member");
    assert.ok([...(ready?.querySelectorAll("p") ?? [])].some((line) => line.textContent?.replaceAll("\u00a0", " ") === `Their data here is deleted on ${date}. Until then you can bring them back.`));
    assert.equal(ready?.querySelector("button")?.textContent, "Bring back");
    const expired = row("Expired removal");
    assert.ok(expired, "the unpurged person is still listed");
    assert.ok([...expired.querySelectorAll("p")].some((line) => line.textContent === "The time to bring them back has ended. Their data here is waiting to be deleted."), "past the deadline, not yet deleted: no date, said plainly");
    assert.doesNotMatch(expired.textContent ?? "", /Their data here is deleted on|Bring back|you can bring them back|Can’t be brought back/);
    assert.equal(expired.querySelector("button"), null);
  }
});

test("a sign-in service with no name yet is called your sign-in service", async () => {
  const document = await renderRoster({
    now: 1,
    activeSignInService: "",
    people: [{ ...base, id: "sv", name: "Maya Rivera", signInName: "maya", signInMethod: "Password", signInWays: { password: true, service: "proven" }, storageBytes: 0 }],
    invites: [],
  });
  const said = [...document.querySelectorAll("li p")].map((p) => p.textContent).filter((line) => line?.startsWith("Signs in"));
  assert.deepEqual(said, ["Signs in with a password or your sign-in service"]);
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

test("each row says its state, so a phone can put a removed person's Bring back under the dated sentence", async () => {
  const document = await renderRoster({
    now: 1,
    people: [
      { ...base, id: "ad", current: true, role: "admin", name: "Sam Rivera", signInName: "sam", signInMethod: "Password", storageBytes: 0 },
      { ...base, id: "p", name: "Pat Lee", signInName: "pat", signInMethod: "Password", state: "paused", canRestore: true, storageBytes: 0 },
      { ...base, id: "r", name: "Rae Kim", signInName: "rae", signInMethod: "Password", state: "being removed", canRestore: true, deletesAt: 2_000_000_000, restoreDeadlinePassed: false, storageBytes: 0 },
    ],
    invites: [],
  });
  const rows = [...document.querySelectorAll("li")].map((li) => li.getAttribute("data-state"));
  assert.deepEqual(rows, ["active", "paused", "being removed"]);
  const removed = document.querySelector('li[data-state="being removed"]');
  const sentence = [...(removed?.querySelectorAll("p") ?? [])].find((p) => p.textContent?.startsWith("Their data here is deleted on"));
  const bringBack = [...(removed?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Bring back");
  assert.ok(sentence && bringBack);
  assert.ok(sentence.compareDocumentPosition(bringBack) & 4, "Bring back follows the sentence it belongs under");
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

test("the Pause and Remove steps say who loses what now, and Remove says the days the server keeps the data", async () => {
  const { confirmationWords } = await import("./people-roster.tsx");
  assert.equal(
    confirmationWords("remove", "Maya Rivera"),
    "Their data sources stop syncing, and their apps, scripts and devices lose access now. Their data here is deleted in 7 days. Until then you can bring them back."
  );
  assert.equal(
    confirmationWords("pause", "Maya Rivera"),
    "Maya Rivera can’t sign in. Their data sources stop syncing, and their apps, scripts and devices lose access now. Nothing is deleted. You can let them back in any time."
  );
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
      { ...base, id: "maya", name: "Maya Rivera", signInContact: "maya@example.test", signInService: "Hearth", joinedThroughService: { service: "Hearth", at: "2026-12-08T12:00:00.000Z" }, noLongerIn: null },
      {
        ...base,
        id: "alex",
        name: "Alex Kim",
        signInContact: "alex",
        signInService: "Hearth",
        // Joined through the service as it was named then; it is called Hearth now.
        joinedThroughService: { service: "Pocket", at: "2026-12-01T12:00:00.000Z" },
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
  const row = (name: string) => [...document.querySelectorAll("li")].find((item) => item.textContent?.includes(name))?.textContent?.replaceAll("\u00a0", " ") ?? "";
  assert.match(row("Maya Rivera"), /Joined through Hearth on Dec 8, 2026/u);
  assert.doesNotMatch(row("Maya Rivera"), /No longer in/u);
  assert.match(row("Alex Kim"), /Joined through Pocket on Dec 1, 2026/u);
  assert.match(row("Alex Kim"), /No longer in family \(as of Dec 8, 2026\)/u);
  assert.doesNotMatch(row("Jo Rivera"), /Joined through/u, "an invited person did not join by the rule");
});

test("a person whose size is not known yet shows the honest missing observation", async () => {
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
  assert.equal([...document.querySelectorAll("li p")].at(-1)?.textContent, "Space used: Not measured yet");
});

test("a person with nothing connected shows Nothing stored yet alone, and no sign-in line is a dash", async () => {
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
  assert.ok(!row.includes("Space used"), "nothing stored reads alone, with no label");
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
  // The space cell is the row's last paragraph. A figure carries its phone label; the empty figure stands alone.
  const cells = [...document.querySelectorAll("li")].map((item) => [...item.querySelectorAll("p")].at(-1)?.textContent);
  assert.deepEqual(cells, [
    "Nothing stored yet",
    "Space used: Less than 1 MB",
    "Space used: 1 MB",
    "Space used: 1.3 GB",
    "Space used: Not measured yet",
  ]);
});

test("a roster row shows the person's picture when one is stored, and initials when none is", async () => {
  const document = await renderRoster({
    now: 1,
    people: [
      { ...base, id: "maya", name: "Maya Rivera", signInName: "maya", signInMethod: "Pocket ID", storageBytes: 0, hasPicture: true },
      { ...base, id: "jo", name: "Jo Rivera", signInName: "jo", signInMethod: "Password", storageBytes: 0, hasPicture: false },
    ],
    invites: [],
  });
  const img = document.querySelector("img");
  assert.equal(img?.getAttribute("alt"), "Maya Rivera");
  assert.equal(img?.getAttribute("src"), "/owner/people/maya/picture");
  const joRow = [...document.querySelectorAll("li")].find((li) => li.textContent?.includes("Jo Rivera"));
  assert.equal(joRow?.querySelector("img"), null);
  assert.ok(joRow?.textContent?.includes("JR"), "initials show when no picture is stored");
});

test("a picture that fails to load falls back to the initials", async () => {
  const { PersonAvatar } = await import("./people-roster.tsx");
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
  const host = dom.window.document.createElement("div");
  dom.window.document.body.append(host);
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true })) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
  }
  try {
    const root = createRoot(host);
    act(() => root.render(<PersonAvatar person={{ id: "maya", name: "Maya Rivera", hasPicture: true }} />));
    const img = host.querySelector("img");
    assert.equal(img?.getAttribute("alt"), "Maya Rivera");
    act(() => img?.dispatchEvent(new dom.window.Event("error", { bubbles: true })));
    assert.equal(host.querySelector("img"), null);
    assert.equal(host.textContent, "MR");
    act(() => root.unmount());
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
