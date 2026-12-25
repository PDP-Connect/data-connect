// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The words the server writes for PostgreSQL: the limits of one tsvector, and
// the marks that say something is missing. word-search.postgres.test.ts shows
// that PostgreSQL accepts the results.

import assert from "node:assert/strict";
import test from "node:test";
import {
  CUT_DOCUMENT_QUERY,
  postgresSearchDocument,
  postgresWordQuery,
  searchExcerpt,
} from "../server/search-words.ts";
import { differentWords } from "./helpers/different-words.ts";

const UNPLACED = "'#unplaced'";
/** What PostgreSQL counts for a tsvector: each word, and 2 bytes for each position with up to 4 around them. */
function postgresBytes(document: string): number {
  return document
    .split(" ")
    .map((part) => {
      const [, word = "", positions] = /^'(.*)'(?::([\d,]+))?$/.exec(part) ?? [];
      return Buffer.byteLength(word) + (positions ? 4 + 2 * positions.split(",").length : 0);
    })
    .reduce((sum, bytes) => sum + bytes, 0);
}

test("the words of a text have their positions", () => {
  assert.equal(
    postgresSearchDocument("Bill from Billing@Stripe.com, 'bill'"),
    "'bill':1,6 'from':2 'billing':3 'stripe':4 'com':5"
  );
  assert.equal(postgresSearchDocument("--- !!!"), "");
});

test("a text over a limit loses positions first, then its last words, and says so", () => {
  const manyTimes = postgresSearchDocument("again ".repeat(300));
  assert.ok(manyTimes.startsWith(`${UNPLACED} 'again':1,2,`));
  assert.equal(manyTimes.split(",").length, 255);

  const far = postgresSearchDocument(`${"again ".repeat(16_383)}end`);
  assert.ok(far.endsWith(" 'end'"), "PostgreSQL has no position this far");

  const fits = postgresSearchDocument(differentWords(170_000));
  assert.ok(fits.startsWith(UNPLACED) && !fits.includes(CUT_DOCUMENT_QUERY) && !fits.includes(":"));

  const cut = postgresSearchDocument(differentWords(400_000));
  assert.ok(cut.startsWith(UNPLACED) && cut.endsWith(CUT_DOCUMENT_QUERY));
  assert.ok(cut.includes("'w0q'"));
  for (const document of [manyTimes, far, fits, cut]) {
    assert.ok(postgresBytes(document) <= 1_048_575, `${postgresBytes(document)} bytes`);
  }
  assert.ok(postgresBytes(cut) > 1_000_000, "no more is cut than needed");
});

test("a word too long for PostgreSQL is cut the same in a text and in a query, at a whole character", () => {
  const word = "é".repeat(3000);
  assert.equal(postgresSearchDocument(word), `'${"e".repeat(2046)}':1`);
  assert.equal(postgresWordQuery(word)?.document, `('${"e".repeat(2046)}')`);
  const wide = /^'(.*)':1$/.exec(postgresSearchDocument("字".repeat(1000)))?.[1] ?? "";
  assert.equal(wide, "字".repeat(682));
  // The whole word decides.
  assert.equal(searchExcerpt(`${"a".repeat(2050)}b`, `${"a".repeat(2050)}c`), null);
});

test("the parts of a query between spaces are phrases, and all must match", () => {
  assert.equal(postgresWordQuery("Stripe")?.document, "('stripe')");
  assert.deepEqual(postgresWordQuery("mail a/b"), {
    document: "(('mail') & ('a' <-> 'b')) | ('mail' & 'a' & 'b' & '#unplaced')",
    rank: "('mail') & ('a' <-> 'b')",
  });
  for (const q of ["", "  ", "@", "' | '"]) {
    assert.equal(postgresWordQuery(q), null, q);
  }
});

test("an excerpt marks the match, also far into a long text, and is null without one", () => {
  assert.equal(searchExcerpt("Receipt from billing@stripe.com", "STRIPE"), "Receipt from billing@<mark>stripe</mark>.com");
  assert.equal(searchExcerpt("a widget by acme", "acme/widget"), null);
  const long = `first ${differentWords(100_000)} needle in ${"needle ".repeat(20_000)}`;
  const started = performance.now();
  const excerpt = searchExcerpt(long, "first needle") ?? "";
  assert.ok(excerpt.includes("<mark>"), excerpt);
  assert.ok(excerpt.length < 1000);
  assert.ok(performance.now() - started < 10_000, "the time does not grow with the square of the matches");
  assert.equal(searchExcerpt(long, "first absent"), null);
});
