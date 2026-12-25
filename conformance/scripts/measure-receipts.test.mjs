// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkedParts, stageJoined, stageSlice } from "./measure-receipts.mjs";

const suite = "s".repeat(40);
const product = "a".repeat(40);
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
const receipt = (select) => ({
  format: "pdpp-run/1", executor: "suite", status: "complete", cleanup: { ok: true },
  suite: { revision: suite }, subject: { pins: { product } }, built: { reported: { product } },
  select, partial: true, exit: 2, steps: ["private-log-marker"],
});

test("stages only complete public receipts for the exact plan and checkout", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dc-conformance-receipts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const plans = join(root, "plans");
  const parts = join(root, "parts");
  const part = join(parts, "dc-conformance-part-0");
  const plan = join(plans, "slice-0.txt");
  mkdirSync(join(source, "executor"), { recursive: true });
  mkdirSync(plans);
  mkdirSync(parts);
  write(join(plans, "slices.json"), [0]);
  writeFileSync(plan, "family:one\n");
  write(join(source, "records.json"), { format: "pdpp-run-records/1" });
  write(join(source, "executor", "assessment.json"), { suite: { revision: suite } });
  assert.throws(() => checkedParts(plans, parts, suite, product), /Missing or extra/);
  write(join(source, "run.json"), receipt(["family:other"]));
  assert.throws(() => stageSlice(source, part, plan, suite, product), /exact plan/);
  assert.equal(existsSync(part), false);
  const valid = receipt(["family:one"]);
  write(join(source, "run.json"), { ...valid, built: { reported: { product: "b".repeat(40) } } });
  assert.throws(() => stageSlice(source, part, plan, suite, product), /exact plan/);
  write(join(source, "run.json"), { ...valid, cleanup: { ok: false } });
  assert.throws(() => stageSlice(source, part, plan, suite, product), /cleanup/);
  write(join(source, "run.json"), valid);
  stageSlice(source, part, plan, suite, product);
  assert.equal(readFileSync(join(part, "run.json"), "utf8").includes("private-log-marker"), false);
  assert.deepEqual(checkedParts(plans, parts, suite, product), [part]);
  write(join(source, "assessment.json"), { suite: { revision: suite } });
  assert.throws(() => stageJoined(source, join(root, "public"), suite, product), /not complete/);
  write(join(source, "run.json"), { ...valid, partial: false });
  const output = join(root, "public");
  assert.throws(() => stageJoined(source, output, suite, product), { code: "ENOENT" });
  assert.equal(existsSync(output), false);
  const markdown = "# Public assessment\n";
  writeFileSync(join(source, "assessment.md"), markdown);
  stageJoined(source, output, suite, product);
  assert.ok(existsSync(join(output, "assessment.json")));
  assert.equal(readFileSync(join(output, "assessment.md"), "utf8"), markdown);
  assert.deepEqual(readdirSync(output).sort(), ["assessment.json", "assessment.md", "run.json"]);
  assert.equal(readFileSync(join(output, "run.json"), "utf8").includes("private-log-marker"), false);
});
