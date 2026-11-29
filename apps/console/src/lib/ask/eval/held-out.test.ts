// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEV_SET } from "./dev-set/index.ts";
import { HELD_OUT_ENV, HELD_OUT_REQUIRED_ENV, heldOutVerdict, loadHeldOut, NOT_PROVIDED } from "./held-out.ts";

/** A temporary directory of invented files; the real sealed set is never used here. */
function withDir(files: Record<string, string>, run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "ask-held-out-test-"));
  try {
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(dir, name), text);
    }
    run(dir);
  } finally {
    for (const name of Object.keys(files)) {
      unlinkSync(join(dir, name));
    }
    rmdirSync(dir);
  }
}

describe("held-out loader", () => {
  it("reports absent when the variable is unset, non-passing locally and a failure in CI", () => {
    const result = loadHeldOut({});
    assert.deepEqual(result, { status: "absent" });
    assert.equal(heldOutVerdict(result, false), "not-provided");
    assert.equal(heldOutVerdict(result, true), "fail");
  });

  it("loads a valid directory, from a single conversation or an array per file", () => {
    withDir({ "a.json": JSON.stringify(DEV_SET[0]), "b.json": JSON.stringify([DEV_SET[1]]) }, (dir) => {
      const result = loadHeldOut({ [HELD_OUT_ENV]: dir });
      assert.equal(result.status, "loaded");
      assert.equal(result.status === "loaded" && result.conversations.length, 2);
      assert.equal(heldOutVerdict(result, true), "pass");
    });
  });

  it("fails when the variable is set and the directory is missing", () => {
    const result = loadHeldOut({ [HELD_OUT_ENV]: join(tmpdir(), "ask-held-out-does-not-exist") });
    assert.deepEqual(result, { errors: [{ code: "directory-unreadable", path: HELD_OUT_ENV }], status: "invalid" });
    assert.equal(heldOutVerdict(result, false), "fail");
  });

  it("fails on a file that is not valid, and reports names and codes only", () => {
    withDir({ "bad.json": '{"id": "PRIVATE-VALUE", "turns": ' }, (dir) => {
      const result = loadHeldOut({ [HELD_OUT_ENV]: dir });
      assert.deepEqual(result, {
        errors: [{ code: "file-unreadable-or-not-json", path: "bad.json" }],
        status: "invalid",
      });
    });
    withDir({ "wrong.json": JSON.stringify({ id: "PRIVATE-VALUE" }) }, (dir) => {
      const result = loadHeldOut({ [HELD_OUT_ENV]: dir });
      assert.equal(result.status, "invalid");
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE-VALUE/);
    });
  });

  it("fails on an empty directory", () => {
    withDir({}, (dir) => {
      assert.equal(loadHeldOut({ [HELD_OUT_ENV]: dir }).status, "invalid");
    });
  });

  it("in this run: reports what it has, and fails only when the run requires the set or the set is invalid", () => {
    const result = loadHeldOut();
    const verdict = heldOutVerdict(result, process.env[HELD_OUT_REQUIRED_ENV] === "1");
    if (result.status === "absent") {
      console.log(NOT_PROVIDED);
    }
    assert.notEqual(verdict, "fail", result.status === "invalid" ? JSON.stringify(result.errors) : NOT_PROVIDED);
  });
});
