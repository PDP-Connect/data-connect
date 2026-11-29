// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEV_SET } from "./dev-set/index.ts";
import { oracleRecording, WRONG_RECORDINGS } from "./oracle.ts";
import { applyBars, BARS, CATEGORIES, scoreRecording } from "./scorer.ts";
import { connectionsOf, lookupRecord } from "./world/world.ts";

const ctx = { connectionsOf, record: lookupRecord };
const oracle = oracleRecording(DEV_SET, ctx);
const perfect = scoreRecording(DEV_SET, oracle, ctx);
const missed = (r: ReturnType<typeof scoreRecording>) =>
  CATEGORIES.filter((c) => r.categories[c].passed < r.categories[c].scored);

describe("scorer", () => {
  it("scores the oracle recording 100% in every category, with every value traced", () => {
    for (const c of CATEGORIES) {
      assert.ok(perfect.categories[c].scored > 0, `${c} scored nothing`);
      assert.equal(perfect.categories[c].passed, perfect.categories[c].scored, c);
    }
    assert.deepEqual(perfect.misses, []);
    assert.deepEqual(perfect.untraced, []);
  });

  it("scores an empty recording as missing everything", () => {
    const r = scoreRecording(DEV_SET, { conversations: [] }, ctx);
    for (const c of CATEGORIES) {
      assert.equal(r.categories[c].passed, 0, c);
    }
  });

  for (const [name, wrong] of Object.entries(WRONG_RECORDINGS)) {
    it(`wrong recording "${name}" misses only ${wrong.trips.join(" and ")}`, () => {
      const r = scoreRecording(DEV_SET, wrong.make(oracle), ctx);
      assert.deepEqual(
        missed(r),
        [...wrong.trips].sort((a, b) => CATEGORIES.indexOf(a) - CATEGORIES.indexOf(b))
      );
      assert.equal(r.untraced.length > 0, wrong.untraced === true);
    });
  }

  it("every category has a wrong recording that trips it", () => {
    const tripped = new Set(Object.values(WRONG_RECORDINGS).flatMap((w) => w.trips));
    for (const c of CATEGORIES) {
      assert.ok(tripped.has(c), c);
    }
  });

  it("misses carry codes, never record values", () => {
    const r = scoreRecording(DEV_SET, WRONG_RECORDINGS["total-off-by-one-cent"]?.make(oracle) ?? oracle, ctx);
    assert.ok(r.misses.length > 0);
    assert.doesNotMatch(JSON.stringify(r.misses), /\d+\.\d\d|\$/);
  });
});

describe("bars", () => {
  it("holds the DESIGN §8 numbers", () => {
    assert.equal(BARS.actionMin, 0.85);
    assert.equal(BARS.recordsMin, 0.85);
    assert.equal(BARS.maxUntraced, 0);
    assert.deepEqual([...BARS.exact], ["totals", "refusals", "lifecycle"]);
    assert.equal(BARS.warmPhoneMedianMs, 10_000);
  });

  it("passes only with a held-out report and a phone sample, and says what is not provided", () => {
    const dev = applyBars({ dev: perfect, heldOut: null });
    assert.equal(dev.passed, false);
    assert.ok(dev.checks.some((c) => c.name === "held-out" && c.status === "not-provided"));
    assert.ok(dev.checks.some((c) => c.name === "phone:warm-median" && c.status === "not-provided"));
    const all = applyBars({ dev: perfect, heldOut: perfect, phoneSendToSentenceMs: [8000, 9000, 9500] });
    assert.equal(all.passed, true);
  });

  it("fails on one untraced value, a slow phone, or a miss in an exact category", () => {
    const untraced = scoreRecording(
      DEV_SET,
      WRONG_RECORDINGS["stated-value-not-in-the-record"]?.make(oracle) ?? oracle,
      ctx
    );
    assert.equal(applyBars({ dev: untraced, heldOut: perfect, phoneSendToSentenceMs: [1] }).passed, false);
    assert.equal(
      applyBars({ dev: perfect, heldOut: perfect, phoneSendToSentenceMs: [11_000, 12_000, 9000] }).passed,
      false
    );
    const total = scoreRecording(DEV_SET, WRONG_RECORDINGS["total-off-by-one-cent"]?.make(oracle) ?? oracle, ctx);
    const result = applyBars({ dev: perfect, heldOut: total, phoneSendToSentenceMs: [1] });
    assert.equal(result.passed, false);
    assert.ok(result.checks.some((c) => c.name === "held-out:totals" && c.status === "fail"));
  });

  it("lets held-out action and records fall short of 85% only when the bar says so", () => {
    const ticks = scoreRecording(DEV_SET, WRONG_RECORDINGS["ticks-one-record-short"]?.make(oracle) ?? oracle, ctx);
    // One miss in about sixty is above the bar, but the miss ended in a found list, not a safe pattern.
    const result = applyBars({ dev: perfect, heldOut: ticks, phoneSendToSentenceMs: [1] });
    assert.ok(result.checks.some((c) => c.name === "held-out:records" && c.status === "pass"));
    assert.ok(result.checks.some((c) => c.name === "held-out:misses-are-safe"));
  });
});
