// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";
import { peopleStorage } from "../people/people-model.ts";
import { SHARED_STORAGE_LINE, StorageFigures } from "./storage-figures.tsx";

const NO_CAPACITY_OR_DASH = / of |—/u;

// The admin's /owner/people body as the server sends it (a person's size, null while never measured, 0 for a
// person with no data source), read through the page's own schema. The server total is its own figure (what is
// stored, each thing once), so each test names it.
function storageFrom(
  totals: Map<string, number | null>,
  subjects: Record<string, string>,
  serverStorageBytes: number | null
) {
  return peopleStorage.parse({
    serverStorageBytes,
    people: Object.entries(subjects).map(([subject, name]) => ({
      id: `person-${subject}`,
      name,
      current: false,
      canRestore: false,
      signInName: subject,
      signInContact: null,
      signInMethod: "Password",
      role: "person",
      state: "active",
      storageBytes: totals.get(subject) ?? null,
    })),
    invites: [],
  });
}

function render(storage: ReturnType<typeof storageFrom>) {
  const { document } = new JSDOM(renderToStaticMarkup(<StorageFigures storage={storage} />)).window;
  const row = (kind: string) =>
    [...document.querySelectorAll(`[data-row="${kind}"]`)].map((item) => item.textContent ?? "");
  const note = document.querySelector('[data-note="shared-storage"]')?.textContent ?? null;
  return { document, total: row("server-total"), people: row("person"), note };
}

test("Storage shows the server's total and each person's size, with no capacity", () => {
  // Sam and Maya share 0.5 GB they each keep, so their sizes add up to more than the server stores.
  const { document, total, people, note } = render(
    storageFrom(
      new Map([
        ["sam", 6_400_000_000],
        ["maya", 1_200_000_000],
        ["jo", 0],
      ]),
      { sam: "Sam Rivera", maya: "Maya Rivera", jo: "Jo Rivera" },
      7_100_000_000
    )
  );
  assert.equal(document.querySelector("h1")?.textContent, "Storage");
  assert.ok(document.body.textContent?.includes("Space used by each person"));
  assert.deepEqual(total, ["Server total7.1 GB"], "the server's own total, not the people's sizes added");
  assert.deepEqual(people, ["Sam Rivera6.4 GB", "Maya Rivera1.2 GB", "Jo RiveraNothing stored yet"]);
  assert.equal(note, SHARED_STORAGE_LINE);
  assert.equal(
    note,
    "Something kept once can count for more than one person, so these can add up to more than the total."
  );
  assert.doesNotMatch(document.body.textContent ?? "", NO_CAPACITY_OR_DASH, "no capacity is claimed and no dash");
});

test("Storage distinguishes an unmeasured size from a running measurement", () => {
  const { document, total, people } = render(
    storageFrom(
      new Map([
        ["sam", 6_400_000_000],
        ["maya", null],
      ]),
      { sam: "Sam Rivera", maya: "Maya Rivera" },
      null
    )
  );
  assert.deepEqual(total, ["Server totalNot measured yet"]);
  assert.deepEqual(people, ["Sam Rivera6.4 GB", "Maya RiveraNot measured yet"]);
  assert.ok(!document.body.textContent?.includes("—"));
});

test("Storage shows the recorded full measurement date beside the size", () => {
  const model = peopleStorage.parse({ serverStorageBytes: 6_400_000_000, serverMeasuredAt: "2026-12-11T21:00:00Z", people: [] });
  assert.deepEqual(render(model).total, ["Server total6.4 GB · measured Dec\u00a011"]);
});

test("Storage with one person has no line about sizes adding up to more than the total", () => {
  const { people, note } = render(storageFrom(new Map([["sam", 6_400_000_000]]), { sam: "Sam Rivera" }, 6_400_000_000));
  assert.deepEqual(people, ["Sam Rivera6.4 GB"]);
  assert.equal(note, null);
});

const unownedCases = [
  [false, false, null],
  [true, false, "Some of this total belongs to no one on this server, so it isn’t in any person’s size."],
  [false, true, "Some data on this server belongs to no one and isn’t counted here."],
  [true, true, "Some of this total belongs to no one on this server, so it isn’t in any person’s size. Other data that belongs to no one isn’t counted here at all."],
] as const;

for (const [countedWithoutPerson, uncountedWithoutSource, expected] of unownedCases) {
  test(`Storage's unowned note matches its server flags (counted=${countedWithoutPerson}, uncounted=${uncountedWithoutSource})`, () => {
    const storage = peopleStorage.parse({
      serverStorageBytes: 128,
      people: [],
      countedWithoutPerson,
      uncountedWithoutSource,
    });
    const { document } = render(storage);
    const total = document.querySelector('[data-row="server-total"]');
    const notes = document.querySelectorAll('[data-note="unowned-storage"]');
    assert.equal(notes.length, expected === null ? 0 : 1);
    assert.equal(notes[0]?.textContent ?? null, expected);
    if (expected !== null) {
      assert.equal(total?.nextElementSibling, notes[0], "one paragraph immediately after the total");
    }
  });
}
