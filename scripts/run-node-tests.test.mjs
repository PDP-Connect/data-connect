// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { localNodeTestArgs } from "./run-node-tests.mjs";

function withCi(value, run) {
  const prior = process.env.CI;
  if (value === undefined) {
    delete process.env.CI;
  } else {
    process.env.CI = value;
  }
  try {
    run();
  } finally {
    if (prior === undefined) {
      delete process.env.CI;
    } else {
      process.env.CI = prior;
    }
  }
}

for (const ci of [undefined, "", "1", "true"]) {
  test(`adds the default test concurrency when CI=${JSON.stringify(ci)}`, () => {
    withCi(ci, () => {
      assert.deepEqual(localNodeTestArgs(["--import", "tsx", "--test", "a.test.ts"]), [
        "--import",
        "tsx",
        "--test",
        "--test-concurrency=2",
        "a.test.ts",
      ]);
    });
  });
}

test("keeps an explicit --test-concurrency value, even under CI", () => {
  withCi("1", () => {
    const spaced = ["--test", "--test-concurrency", "8", "a.test.ts"];
    const joined = ["--test", "--test-concurrency=8", "a.test.ts"];
    assert.deepEqual(localNodeTestArgs(spaced), spaced);
    assert.deepEqual(localNodeTestArgs(joined), joined);
  });
});

test("leaves invocations without --test untouched, even under CI", () => {
  withCi("1", () => {
    const args = ["--import", "tsx", "script.ts"];
    assert.deepEqual(localNodeTestArgs(args), args);
  });
});

test("PDPP_NODE_TEST_CONCURRENCY raises the default bound", () => {
  assert.deepEqual(localNodeTestArgs(["--test", "a.test.ts"], { PDPP_NODE_TEST_CONCURRENCY: "4" }), [
    "--test",
    "--test-concurrency=4",
    "a.test.ts",
  ]);
  assert.deepEqual(localNodeTestArgs(["--test", "a.test.ts"], { PDPP_NODE_TEST_CONCURRENCY: "" }), [
    "--test",
    "--test-concurrency=2",
    "a.test.ts",
  ]);
});

test("an explicit --test-concurrency still wins over PDPP_NODE_TEST_CONCURRENCY", () => {
  const args = ["--test", "--test-concurrency=8", "a.test.ts"];
  assert.deepEqual(localNodeTestArgs(args, { PDPP_NODE_TEST_CONCURRENCY: "4" }), args);
});

for (const value of ["0", "-1", "two", "1.5", "65", "99999999999999999999"]) {
  test(`rejects PDPP_NODE_TEST_CONCURRENCY=${JSON.stringify(value)}`, () => {
    assert.throws(
      () => localNodeTestArgs(["--test", "a.test.ts"], { PDPP_NODE_TEST_CONCURRENCY: value }),
      /must be a positive integer/
    );
  });
}

test("PDPP_NODE_TEST_SHARD runs one slice of the files", () => {
  assert.deepEqual(localNodeTestArgs(["--test", "a.test.ts"], { PDPP_NODE_TEST_SHARD: "2/3" }), [
    "--test",
    "--test-concurrency=2",
    "--test-shard=2/3",
    "a.test.ts",
  ]);
  for (const explicit of [
    ["--test", "--test-concurrency=8", "--test-shard=1/2", "a.test.ts"],
    ["--test", "--test-concurrency", "8", "--test-shard", "1/2", "a.test.ts"],
  ]) {
    assert.deepEqual(localNodeTestArgs(explicit, { PDPP_NODE_TEST_SHARD: "2/2" }), explicit);
    // An explicit --test-shard wins, so an unused bad value cannot fail the run.
    assert.deepEqual(localNodeTestArgs(explicit, { PDPP_NODE_TEST_SHARD: "bad" }), explicit);
  }
});

for (const value of ["0/2", "3/2", "1", "a/b", "1/0"]) {
  test(`rejects PDPP_NODE_TEST_SHARD=${JSON.stringify(value)}`, () => {
    assert.throws(
      () => localNodeTestArgs(["--test", "a.test.ts"], { PDPP_NODE_TEST_SHARD: value }),
      /must be "index\/total"/
    );
  });
}
