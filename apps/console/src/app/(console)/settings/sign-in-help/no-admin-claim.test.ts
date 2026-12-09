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
    "Couldn’t turn on admin help. You can turn it on later in Settings, under Password and sign-in.",
  ]) {
    assert.equal(claimIn(sentence), undefined, sentence);
  }
});

test("no admin-help sentence says or implies that an admin cannot use the link", async () => {
  const sentences = everySentence();
  assert.ok(sentences.length > 10, "the words file was read");
  const server = await readFile(new URL("../../../../../../../reference-implementation/server/owner-people-routes.ts", import.meta.url), "utf8");
  const forgot = server.match(/const RECOVER_ADMIN_HELP_WAY = `([\s\S]*?)`;/)?.[1];
  assert.ok(forgot, "the Forgot password page's help section was found");
  for (const sentence of [...sentences, forgot.replace(/<[^>]+>/g, " ")]) {
    assert.equal(claimIn(sentence), undefined, sentence);
  }
});
