// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { personStoredBytes } from "pdpp-reference-implementation/people-storage";
import { renderToStaticMarkup } from "react-dom/server";
import { peopleStorage } from "../people/people-model.ts";
import { SHARED_STORAGE_LINE, StorageFigures } from "./storage-figures.tsx";

const NO_CAPACITY_OR_DASH = / of |—/u;

// The admin's /owner/people body, a person's figure made by the server's own rule, read through the page's
// own schema. The server total is its own figure (what is stored, each thing once), so each test names it.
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
      storageBytes: personStoredBytes(totals, subject),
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
      ]),
      { sam: "Sam Rivera", maya: "Maya Rivera", jo: "Jo Rivera" },
      7_100_000_000
    )
  );
  assert.equal(document.querySelector("h1")?.textContent, "Storage");
  assert.ok(document.body.textContent?.includes("Space used by each person"));
  assert.deepEqual(total, ["Server total7.10 GB"], "the server's own total, not the people's sizes added");
  assert.deepEqual(people, ["Sam Rivera6.40 GB", "Maya Rivera1.20 GB", "Jo Rivera0 B"]);
  assert.equal(note, SHARED_STORAGE_LINE);
  assert.equal(
    note,
    "Something kept once can count for more than one person, so these can add up to more than the total."
  );
  assert.doesNotMatch(document.body.textContent ?? "", NO_CAPACITY_OR_DASH, "no capacity is claimed and no dash");
});

test("Storage says a size is being worked out, for a person and for the total", () => {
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
  assert.deepEqual(total, ["Server totalWorking out the size"]);
  assert.deepEqual(people, ["Sam Rivera6.40 GB", "Maya RiveraWorking out the size"]);
  assert.ok(!document.body.textContent?.includes("—"));
});

test("Storage with one person has no line about sizes adding up to more than the total", () => {
  const { people, note } = render(storageFrom(new Map([["sam", 6_400_000_000]]), { sam: "Sam Rivera" }, 6_400_000_000));
  assert.deepEqual(people, ["Sam Rivera6.40 GB"]);
  assert.equal(note, null);
});
