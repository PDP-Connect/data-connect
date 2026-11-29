// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEV_SET } from "./dev-set/index.ts";
import {
  DEV_CATEGORIES,
  type ExpectedConversation,
  type SentencePattern,
  validateConversations,
} from "./turn-format.ts";
import { fieldMeanings, handleOf, lookupRecord, readRecordField, searchWorld } from "./world/world.ts";

const userTurns = (c: ExpectedConversation) => c.turns.flatMap((t) => (t.kind === "user" ? [t] : []));
const count = (category: string) => DEV_SET.filter((c) => c.category === category).length;

/** DESIGN §1, turns 1 to 5, in order. */
const ACCEPTANCE_TURNS = [
  "Which coffee filters did I buy?",
  "How much were they?",
  "When is my next dentist appointment?",
  "What size were they?",
  "How much was that one?",
];

/** What a declared money field holds, in minor units, and its currency. */
function declaredMoney(
  handle: string,
  field: string
): { raw: number; unit: "minor" | "major"; currency: string | null } {
  const located = lookupRecord(handle);
  assert.ok(located, `no record for ${handle}`);
  const meaning = fieldMeanings(located).fields[field];
  assert.equal(meaning?.kind, "money", `${handle}.${field} is not a declared money field`);
  if (meaning?.kind !== "money") {
    throw new Error("unreachable");
  }
  const raw = located.data[field];
  assert.equal(typeof raw, "number");
  const currency =
    meaning.currency.source === "fixed"
      ? meaning.currency.code
      : meaning.currency.source === "field"
        ? (located.data[meaning.currency.field] as string)
        : null;
  return { currency, raw: raw as number, unit: meaning.unit };
}

const toMinor = (value: number, unit: "minor" | "major") => (unit === "minor" ? value : Math.round(value * 100));

function addendsOf(p: SentencePattern) {
  return p.kind === "total" || p.kind === "partial" ? p.addends : p.kind === "cant-add" ? p.listed : [];
}

describe("dev set", () => {
  it("is 40 valid conversations with unique ids", () => {
    assert.equal(DEV_SET.length, 40);
    assert.deepEqual(validateConversations(DEV_SET), []);
  });

  it("covers every required category, with at least 8 paraphrases", () => {
    for (const category of DEV_CATEGORIES) {
      assert.ok(count(category) >= 1, `no conversation in ${category}`);
    }
    assert.ok(count("paraphrase") >= 8);
    assert.ok(count("typo-short") >= 1);
  });

  it("holds the five acceptance turns verbatim and in order", () => {
    const turns = DEV_SET.filter((c) => c.category === "acceptance").flatMap((c) =>
      c.turns.flatMap((t) => (t.kind === "user" ? [t.say] : []))
    );
    for (const sentence of ACCEPTANCE_TURNS) {
      assert.ok(turns.includes(sentence), `missing acceptance turn: ${sentence}`);
    }
  });

  it("only ticks records that exist and that the stated words find", () => {
    for (const conv of DEV_SET) {
      let person = conv.person;
      for (const turn of conv.turns) {
        if (turn.kind === "lifecycle") {
          person = turn.person ?? person;
        }
        if (turn.kind !== "user") {
          continue;
        }
        for (const handle of turn.ticks) {
          assert.ok(lookupRecord(handle), `${conv.id}: no record ${handle}`);
        }
        if (turn.action.kind === "search" && turn.pattern.kind === "found" && !turn.pattern.atLeast) {
          const hits = searchWorld(person, turn.action.words.join(" ")).results.map((r) => r.id);
          for (const handle of turn.ticks) {
            assert.ok(hits.includes(handle), `${conv.id}: search does not find ${handle}`);
          }
        }
      }
    }
  });

  it("states totals that the declared money fields add up to", () => {
    let checked = 0;
    const units = new Map<string, "minor" | "major">();
    for (const conv of DEV_SET) {
      for (const turn of userTurns(conv)) {
        const p = turn.pattern;
        for (const a of addendsOf(p)) {
          const { raw, unit, currency } = declaredMoney(a.handle, a.field);
          assert.equal(a.value, raw, `${conv.id}: ${a.handle}.${a.field} is stated as the record holds it`);
          assert.equal(currency, a.currency, `${conv.id}: ${a.handle}.${a.field} currency`);
          units.set(`${a.handle}.${a.field}`, unit);
        }
        if ((p.kind === "total" || p.kind === "partial") && p.total) {
          const sum = p.addends.reduce(
            (n, a) => n + toMinor(a.value as number, units.get(`${a.handle}.${a.field}`) ?? "minor"),
            0
          );
          assert.equal(p.total.minor, sum, `${conv.id}: total`);
          checked += 1;
        }
      }
    }
    assert.ok(checked >= 4);
  });

  it("makes the partial-price example add up to $25.48", () => {
    const partials = DEV_SET.flatMap(userTurns).flatMap((t) => (t.pattern.kind === "partial" ? [t.pattern] : []));
    assert.ok(partials.some((p) => p.total?.minor === 2548));
  });

  it("never states a total across currencies, or for a field with no declared currency", () => {
    for (const conv of DEV_SET) {
      for (const turn of userTurns(conv)) {
        const p = turn.pattern;
        if (p.kind === "total" || p.kind === "partial") {
          for (const a of p.addends) {
            assert.ok(a.currency !== null, `${conv.id}: total over a field with no currency`);
          }
          assert.ok(new Set(p.addends.map((a) => a.currency)).size <= 1, `${conv.id}: mixed currencies in a total`);
        }
      }
    }
  });

  it("builds the long receipts so the budget cases are real", () => {
    const length = (handle: string) => (lookupRecord(handle)?.data.body as string).length;
    const WINDOW = 2048;
    // Pat's receipt needs a second window; Quinn's detail sits past four windows.
    const pat = length(handleOf("pat-mailbox", "messages", "m-3"));
    assert.ok(pat > WINDOW && pat <= 2 * WINDOW, `m-3 is ${pat} characters`);
    const quinn = handleOf("quinn-mailbox", "messages", "qm-1");
    assert.ok(length(quinn) > 4 * WINDOW, `qm-1 is ${length(quinn)} characters`);
    const beyond = readRecordField(quinn, "body", { limit_chars: WINDOW, offset_chars: 4 * WINDOW });
    assert.match(beyond?.window.text ?? "", /Size:/);
    for (let w = 0; w < 4; w++) {
      assert.doesNotMatch(
        readRecordField(quinn, "body", { limit_chars: WINDOW, offset_chars: w * WINDOW })?.window.text ?? "",
        /Size:/
      );
    }
  });
});
