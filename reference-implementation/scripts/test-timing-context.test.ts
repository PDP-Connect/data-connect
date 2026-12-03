// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { testTimingContext } from "./test-timing-context.ts";

test("timing identity is available in the selected test-file process", () => {
  assert.deepEqual(
    testTimingContext("test/example.test.ts", "run-1", "test/example.test.ts", "/repo"),
    { file: "test/example.test.ts", runId: "run-1" }
  );
});

test("timing identity is not inherited by spawned fixture processes", () => {
  assert.equal(
    testTimingContext("test/example.test.ts", "run-1", "test/fixtures/server.mjs", "/repo"),
    undefined
  );
});
