// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { knownBrowserCookie, readKnownBrowser } from "../server/known-browser.ts";

const KEY = randomBytes(32);
const PERSON = { browserRevision: "first", subjectId: "person_a" };
const DAY_MS = 24 * 60 * 60 * 1000;

function mark(): string {
  return knownBrowserCookie(KEY, PERSON, { sameSite: "lax", secure: true }).split(";", 1)[0] ?? "";
}

test("a mark is good for one server, one person and one password", () => {
  const cookie = mark();
  assert.equal(readKnownBrowser(cookie, KEY, PERSON)?.subjectId, PERSON.subjectId);
  assert.equal(readKnownBrowser(cookie, randomBytes(32), PERSON), null);
  assert.equal(readKnownBrowser(cookie, KEY, { ...PERSON, subjectId: "person_b" }), null);
  assert.equal(readKnownBrowser(cookie, KEY, { ...PERSON, browserRevision: "second" }), null);
});

test("a mark ends after 400 days, also when the browser keeps the cookie", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  const cookie = mark();
  t.mock.timers.setTime(Date.UTC(2026, 0, 1) + 399 * DAY_MS);
  assert.ok(readKnownBrowser(cookie, KEY, PERSON));
  t.mock.timers.setTime(Date.UTC(2026, 0, 1) + 401 * DAY_MS);
  assert.equal(readKnownBrowser(cookie, KEY, PERSON), null);
});
