// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A help link works in the person's browser for whoever is using it, so an admin who shares that browser can use
// it. No page may say or imply otherwise (design lead, #1418). Every sentence about admin help is written once,
// in sign-in-help-words.ts; this reads each of them, with names filled in, and the server's Forgot password
// section that mentions help.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as words from "./sign-in-help-words.ts";

/** Sentences that say or imply an admin cannot use a help link, or cannot learn the password it sets. */
const CLAIMS: readonly RegExp[] = [
  /can(?:’|')?t use it for you/i,
  /won(?:’|')?t see (?:the|your|their) (?:new )?password/i,
  /\badmins?\b[^.]*\b(?:can(?:’|')?t|cannot|won(?:’|')?t|is unable to|are unable to)\b[^.]*\b(?:use|open|sign in as|choose|see)\b/i,
  /\b(?:only you|nobody else|no one else|no other person|not even an admin)\b[^.]*\b(?:can|could)\b/i,
  /\bwho (?:made|sent) (?:it|the link)\b[^.]*\b(?:can(?:’|')?t|cannot|won(?:’|')?t)\b/i,
];

function claimIn(text: string): RegExp | undefined {
  return CLAIMS.find((claim) => claim.test(text));
}

function everySentence(): string[] {
  const found: string[] = [];
  for (const [name, value] of Object.entries(words)) {
    if (typeof value === "string") found.push(`${name}: ${value}`);
    if (typeof value === "function" && value.length <= 2) {
      try {
        const out = (value as (a: unknown, b: unknown) => unknown)("Maya", "3 Dec 2026");
        if (typeof out === "string") found.push(`${name}: ${out}`);
      } catch {
        // A function that wants other input (a schema, an event) writes no page sentence by itself.
      }
    }
  }
  return found;
}

test("the claim check catches the sentences it is meant to stop", () => {
  for (const sentence of [
    "The person who sent it can’t use it for you.",
    "You won’t see the password.",
    "An admin can’t use this link.",
    "Only you can use this link.",
  ]) {
    assert.ok(claimIn(sentence), sentence);
  }
  for (const sentence of [
    "It works only in the browser where you turned this on, for whoever is using it.",
    "This link can’t be used any more. Ask for a new one.",
    "Couldn’t turn on sign-in help. You can turn it on later in Settings, under My sign-in.",
  ]) {
    assert.equal(claimIn(sentence), undefined, sentence);
  }
});

test("no admin-help sentence says or implies that an admin cannot use the link", async () => {
  const sentences = everySentence();
  assert.ok(sentences.length > 10, "the words file was read");
  const server = await readFile(new URL("../../../../../../../reference-implementation/server/owner-people-routes.ts", import.meta.url), "utf8");
  // Found by what it shows, not by the constant that holds it.
  const forgot = server.match(/<section[^>]*>\s*<h2>Ask the person who manages this DataConnect<\/h2>[\s\S]*?<\/section>/)?.[0];
  assert.ok(forgot, "the Forgot password page's help section was found");
  for (const sentence of [...sentences, forgot.replace(/<[^>]+>/g, " ")]) {
    assert.equal(claimIn(sentence), undefined, sentence);
  }
});

/** A sentence that names who set the password. The server knows only that the link was used in that browser. */
const SAYS_WHO = /\b(?:you|maya|sam|someone|an admin|the admin)\s+(?:chose|set|reset|changed)\b|\breset your sign-in\b/i;

test("no Activity line or Home notice says who set the new password", () => {
  const lines: string[] = [];
  for (const role of ["helper", "person"] as const) {
    for (const kind of ["issued", "used", "expired", "cancelled"] as const) {
      for (const otherName of ["Sam", ""]) {
        lines.push(words.activitySentence({ id: "hlp_1", at: 0, kind, otherName, reason: kind === "cancelled" ? "turned_off" : null, role }));
      }
    }
  }
  lines.push(words.noticeSentence("Sam", "3 Dec 2026"), words.noticeSentence("", "3 Dec 2026"));
  for (const line of lines) {
    assert.equal(SAYS_WHO.test(line), false, line);
  }
  assert.equal(words.noticeSentence("Sam", "3 Dec 2026"),
    "The sign-in help link Sam made was used to set a new password on 3 Dec 2026. If this wasn’t you, change your password and turn off sign-in help.");
});

/**
 * The feature has one name, sign-in help (design lead, #1550): no sentence a person reads calls it "admin help".
 * "Let an admin help me get back in" uses help as a verb, not as the feature's name.
 */
const OTHER_NAME = /\badmin help\b(?!\s+(?:me|you|them|her|him)\b)/i;

test("every sentence a person reads calls the feature sign-in help", async () => {
  const lines = everySentence();
  for (const role of ["helper", "person"] as const) {
    for (const reason of ["turned_off", "replaced", "access_ended", "admin_role_removed", "restored", null] as const) {
      for (const otherName of ["Sam", ""]) {
        lines.push(words.activitySentence({ id: "hlp_1", at: 0, kind: "cancelled", otherName, reason, role }));
      }
    }
  }
  for (const line of lines) {
    assert.equal(OTHER_NAME.test(line), false, line);
  }
  assert.equal(
    words.activitySentence({ id: "hlp_1", at: 0, kind: "cancelled", otherName: "Sam", reason: "turned_off", role: "helper" }),
    "Your link for Sam was cancelled: Sam turned off sign-in help.",
  );
  // The server's own refusals reach a person through the console and tools.
  const server = await readFile(new URL("../../../../../../../reference-implementation/server/owner-people-routes.ts", import.meta.url), "utf8");
  const literals = server.match(/"[^"\n]*"|`[^`\n]*`/g) ?? [];
  assert.deepEqual(literals.filter((literal) => OTHER_NAME.test(literal)), []);
});
