// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const script = new URL("./people-known-red-gate.mjs", import.meta.url).pathname;

test("People merge gate", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "people-gate-"));
  const fixture = join(dir, "ledger.json");
  const run = (base) => spawnSync(process.execPath, [script, base, fixture], { encoding: "utf8" });
  try {
    await t.test("blocks all known gaps on a gated base", () => {
      writeFileSync(fixture, JSON.stringify({ tests: {
        first: { status: "known_red", slice: "S1", reason: "first gap" },
        second: { status: "known_red", slice: "S2", reason: "second gap" },
      } }));
      const result = run("design/set1-on-integration-1126");
      assert.equal(result.status, 1);
      assert.match(result.stderr, /cannot merge into design\/set1-on-integration-1126/);
      assert.match(result.stderr, /first \(S1\): first gap/);
      assert.match(result.stderr, /second \(S2\): second gap/);
      assert.equal(run("integration").status, 1);
      assert.equal(run("main").status, 1);
    });
    await t.test("allows green guards", () => {
      writeFileSync(fixture, JSON.stringify({ tests: { safe: { status: "green_guard" } } }));
      assert.equal(run("main").status, 0);
    });
    await t.test("allows ungated bases", () => {
      writeFileSync(fixture, "invalid JSON");
      const result = run("feat/people");
      assert.equal(result.status, 0);
      assert.match(result.stdout, /not a gated base/);
    });
    await t.test("allows a missing fixture", () => {
      rmSync(fixture);
      assert.equal(run("integration").status, 0);
    });
    await t.test("rejects malformed JSON", () => {
      writeFileSync(fixture, "invalid JSON");
      const result = run("main");
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Malformed JSON/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
