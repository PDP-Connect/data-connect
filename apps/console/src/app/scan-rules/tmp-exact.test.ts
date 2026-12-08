import assert from "node:assert/strict";
import test from "node:test";
import { checkScanRule, readAllowlistEntries } from "../../lib/source-scan.ts";
import { rule as a } from "./page-spacing.rule.ts";
import { rule as b } from "./page-font-size.rule.ts";
import { rule as c } from "./page-list-row.rule.ts";
import { rule as d } from "./page-fold.rule.ts";
import { rule as e } from "./page-filled-buttons.rule.ts";
test("tmp: lists are exact", () => {
  for (const r of [a, b, c, d, e]) {
    const res = checkScanRule(r);
    const listed = readAllowlistEntries(r.rule);
    assert.deepEqual(res.stale, [], r.rule);
    assert.deepEqual(res.gone, [], r.rule);
    assert.equal(res.unlisted.size, 0, r.rule);
    assert.equal(res.grown.size, 0, r.rule);
    assert.deepEqual([...listed.keys()].sort(), [...res.breaking.keys()].sort(), r.rule);
    const diff = [...listed].filter(([f, en]) => en.count !== res.breaking.get(f)?.length).map(([f]) => f);
    assert.deepEqual(diff, [], r.rule + " counts");
  }
});
