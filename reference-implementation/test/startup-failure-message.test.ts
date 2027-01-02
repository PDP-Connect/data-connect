// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import { startupFailureExitCode, startupFailureMessage } from "../server/startup-failure-message.ts";

test("a port that is taken is named in plain words", async () => {
  const first = createServer().listen(0, "127.0.0.1");
  await new Promise((done) => first.once("listening", done));
  const { port } = first.address() as { port: number };
  const error = await new Promise((done) => createServer().once("error", done).listen(port, "127.0.0.1"));
  first.close();
  assert.match(startupFailureMessage(error), /port it needs is already in use/);
});

test("a full disk is named, and every other failure keeps the general words", () => {
  assert.match(startupFailureMessage(Object.assign(new Error("x"), { code: "ENOSPC" })), /the disk is full/);
  for (const error of [new Error("EADDRINUSE"), { code: "OTHER" }, null, "ENOSPC"]) {
    assert.equal(startupFailureMessage(error), "startup failed");
  }
});

test("a typed disk-full exit is reserved; text or unrelated codes do not trigger it", () => {
  for (const code of ["ENOSPC", "SQLITE_FULL"]) {
    assert.equal(startupFailureExitCode({ code }), 74);
    assert.match(startupFailureMessage({ code }), /disk is full/);
  }
  for (const error of [new Error("ENOSPC"), { code: "OTHER" }, null]) {
    assert.equal(startupFailureExitCode(error), 1);
  }
});
