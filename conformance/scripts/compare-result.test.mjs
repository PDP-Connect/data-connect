// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compareResults, main } from "./compare-result.mjs";

const row = (verdict, { role = "authorization-server", id = "4.6-3", evidenceMode = "observed" } = {}) =>
  ({ record: { role, id }, state: "selected", verdict, evidenceMode });
const report = (records, revision = "a".repeat(40), sha256 = "b".repeat(64)) =>
  ({ suite: { revision }, spec: { sha256 }, records });
const compare = (before, after) => compareResults(report(before), report(after));

test("lost measured pass is red after a decline or disappearance", () => {
  for (const after of [
    [row("inconclusive")], [row("not-run")], [row("pass", { evidenceMode: "attested" })],
    [{ record: row("pass").record, state: "not-applicable" }],
    [row("pass", { role: "resource-server" })],
  ]) {
    const out = compare([row("pass")], after);
    assert.equal(out.exit, 1);
    assert.ok(out.findings.some(({ role, status }) => role === "authorization-server" && status === "LOST"));
  }
  assert.equal(compare([row("pass")], [row("fail")]).findings[0].status, "REGRESSED");
});

test("new failure is red both from an old non-pass and under another role", () => {
  for (const [base, current] of [
    [[row("not-run")], [row("fail")]],
    [[row("fail")], [row("fail"), row("fail", { role: "resource-server" })]],
  ]) {
    const out = compare(base, current);
    assert.equal(out.exit, 1);
    assert.equal(out.findings.length, 1);
    assert.equal(out.findings[0].status, "NEW FAIL");
  }
});

test("gains are reported and green", () => {
  const out = compare([row("not-run")], [row("pass"), row("pass", { id: "4.6-4" })]);
  assert.equal(out.exit, 0);
  assert.deepEqual(out.findings.map(({ status }) => status), ["IMPROVED", "IMPROVED"]);
});

test("stable fail, inconclusive and not-run are green with no new passes claimed", () => {
  const unchanged = [row("fail"), row("not-run", { id: "4.6-4" }), row("inconclusive", { id: "4.6-5" })];
  assert.deepEqual(compare(unchanged, unchanged), { findings: [], exit: 0 });
});

test("different suite revision or Core text refuses comparison", () => {
  const records = [row("pass")];
  const base = report(records);
  for (const current of [report(records, "c".repeat(40)), report(records, base.suite.revision, "d".repeat(64))]) {
    assert.throws(() => compareResults(base, current), /Record a new baseline with the pin change/u);
  }
});

test("duplicate or malformed rows cannot be silently collapsed", () => {
  assert.throws(() => compare([row("pass")], [row("pass"), row("fail")]), /duplicate record/u);
  assert.throws(() => compare([row("pass")], [null]), /invalid assessment row/u);
});

test("CLI refuses a missing baseline and writes the reason to the CI summary", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dc-conformance-compare-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const current = join(dir, "current.json");
  const summary = join(dir, "step.md");
  writeFileSync(current, JSON.stringify(report([row("pass")])));
  assert.equal(main(["--base", join(dir, "missing.json"), "--new", current, "--summary", summary]), 2);
  assert.match(readFileSync(summary, "utf8"), /Missing committed conformance baseline/u);
  const baseline = join(dir, "baseline.json");
  writeFileSync(baseline, JSON.stringify(report([row("pass", { id: "4.6-4" })])));
  assert.equal(main(["--base", baseline, "--new", current, "--summary", summary]), 1);
  const text = readFileSync(summary, "utf8");
  assert.match(text, /\| 4\.6-4 \| authorization-server \| pass \| missing \| LOST \|/u);
  assert.match(text, /\| 4\.6-3 \| authorization-server \| missing \| pass \| IMPROVED \|/u);
});
