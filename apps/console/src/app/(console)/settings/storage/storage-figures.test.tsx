// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { personStoredBytes, serverStoredBytes } from "pdpp-reference-implementation/people-storage";
import { renderToStaticMarkup } from "react-dom/server";
import { peopleStorage } from "../people/people-model.ts";
import { StorageFigures } from "./storage-figures.tsx";

const NO_CAPACITY_OR_DASH = / of |—/u;

// The admin's /owner/people body, figures made by the server's own rules, read through the page's own schema.
function storageFrom(totals: Map<string, number | null>, subjects: Record<string, string>) {
  return peopleStorage.parse({
    serverStorageBytes: serverStoredBytes(totals),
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
  return { document, total: row("server-total"), people: row("person") };
}

test("Storage shows the server's total and each person's size, with no capacity", () => {
  const { document, total, people } = render(
    storageFrom(
      new Map([
        ["sam", 6_400_000_000],
        ["maya", 1_200_000_000],
      ]),
      { sam: "Sam Rivera", maya: "Maya Rivera", jo: "Jo Rivera" }
    )
  );
  assert.equal(document.querySelector("h1")?.textContent, "Storage");
  assert.ok(document.body.textContent?.includes("Space used by each person"));
  assert.deepEqual(total, ["Server total7.60 GB"]);
  assert.deepEqual(people, ["Sam Rivera6.40 GB", "Maya Rivera1.20 GB", "Jo Rivera0 B"]);
  assert.doesNotMatch(document.body.textContent ?? "", NO_CAPACITY_OR_DASH, "no capacity is claimed and no dash");
});

test("Storage says a size is being worked out, for a person and for the total", () => {
  const { document, total, people } = render(
    storageFrom(
      new Map([
        ["sam", 6_400_000_000],
        ["maya", null],
      ]),
      { sam: "Sam Rivera", maya: "Maya Rivera" }
    )
  );
  assert.deepEqual(total, ["Server totalWorking out the size"]);
  assert.deepEqual(people, ["Sam Rivera6.40 GB", "Maya RiveraWorking out the size"]);
  assert.ok(!document.body.textContent?.includes("—"));
});
