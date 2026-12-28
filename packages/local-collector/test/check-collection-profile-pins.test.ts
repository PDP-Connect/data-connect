// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { checkCollectionProfilePins, runCollectionProfileCheck } from "../scripts/check-collection-profile-pins.ts";

const dig = (digit: string) => `sha256:${digit.repeat(64)}`;
const pinned = (connectorKey: string, version: string, digest = dig("a")) => ({ connectorKey, version, digest });
const published = (connector_key: string, version: string, digest = dig("a")) => ({ connector_key, latest: { version, digest } });

test("a check uses numeric release order and detects a changed digest at an equal version", () => {
  const { rows, exitCode } = checkCollectionProfilePins(
    ["older", "equal", "newer", "changed", "not-listed", "not-pinned"],
    [pinned("older", "0.3.9"), pinned("equal", "1.2.3"), pinned("newer", "0.3.41"), pinned("changed", "0.3.41"), pinned("not-listed", "1.0.0")],
    [published("older", "0.3.41"), published("equal", "1.2.3"), published("newer", "0.3.9"), published("changed", "0.3.41", dig("b")), published("not-pinned", "1.0.0")]
  );
  assert.equal(exitCode, 1);
  assert.deepEqual(rows, [
    { key: "older", builtInVersion: "0.3.9", publishedVersion: "0.3.41", status: "outdated" },
    { key: "equal", builtInVersion: "1.2.3", publishedVersion: "1.2.3", status: "current" },
    { key: "newer", builtInVersion: "0.3.41", publishedVersion: "0.3.9", status: "newer" },
    { key: "changed", builtInVersion: "0.3.41", publishedVersion: "0.3.41", status: "digest_mismatch" },
    { key: "not-listed", builtInVersion: "1.0.0", publishedVersion: null, status: "not_listed" },
    { key: "not-pinned", builtInVersion: null, publishedVersion: "1.0.0", status: "unpinned" },
  ]);
});

test("equal, newer and missing catalogue entries are not outdated", () => {
  const result = checkCollectionProfilePins(["current", "newer", "absent"], [pinned("current", "0.3.41"), pinned("newer", "1.0.0")],
    [published("current", "0.3.41"), published("newer", "0.9.99", dig("b"))]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.rows.map(({ status }) => status), ["current", "newer", "not_listed"]);
});

test("an unreadable version is a data error, never an outdated result", () => {
  assert.throws(() => checkCollectionProfilePins(["bad"], [pinned("bad", "1.2.3")], [published("bad", "broken")]), /Cannot compare collection profile version "broken"/);
});

test("a prerelease pin is named, not reported as an unreadable catalogue", async () => {
  const errors: string[] = [];
  const exit = await runCollectionProfileCheck(["one"], [pinned("one", "0.3.9-canary.1")], async () => [published("one", "0.3.9")], assert.fail,
    (line) => errors.push(line));
  assert.equal(exit, 2);
  assert.match(errors.join(), /Cannot compare collection profile version "0.3.9-canary.1"/);
});

test("catalogue failure is exit 2 without an outdated verdict or row", async () => {
  const lines: string[] = [];
  const errors: string[] = [];
  const exit = await runCollectionProfileCheck(["one"], [pinned("one", "0.3.9")], async () => {
    throw new Error("network unavailable");
  }, (line) => lines.push(line), (line) => errors.push(line));
  assert.equal(exit, 2);
  assert.deepEqual(lines, []);
  assert.deepEqual(errors, ["Could not check built-in collection profiles: could not read the published collection profile catalogue."]);
});

test("the reporting path prints each key and both versions without mutating pins", async () => {
  const pins = [pinned("one", "0.3.9")];
  const before = structuredClone(pins);
  const lines: string[] = [];
  const exit = await runCollectionProfileCheck(["one", "absent"], pins, async () => [published("one", "0.3.41")], (line) => lines.push(line), assert.fail);
  assert.equal(exit, 1);
  assert.deepEqual(lines, [
    "one: built-in 0.3.9, published 0.3.41 (outdated)",
    "absent: built-in not pinned, published not listed (not_listed)",
    "To refresh built-in collection profile pins, run: pnpm --dir packages/local-collector run pin:collection-profiles"
  ]);
  assert.deepEqual(pins, before);
});

test("a current catalogue reports the observed versions without a repair command", async () => {
  const lines: string[] = [];
  const exit = await runCollectionProfileCheck(
    ["one"], [pinned("one", "0.3.41")], async () => [published("one", "0.3.41")],
    (line) => lines.push(line), assert.fail
  );
  assert.equal(exit, 0);
  assert.deepEqual(lines, ["one: built-in 0.3.41, published 0.3.41 (current)"]);
});
