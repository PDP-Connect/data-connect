// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { requireUsableSocketHome } from "../server/reachability/desktop-host.ts";
import { socketHomeLimit } from "../server/reachability/socket-home.ts";
import { publicReachabilityError } from "../server/routes/owner-reachability.ts";

test("a Gozar home must leave room for its longest socket, and the error names folder, length and limit", () => {
  const limit = socketHomeLimit();
  const ok = "/".padEnd(limit, "a");
  assert.equal(Buffer.byteLength(ok), limit);
  assert.doesNotThrow(() => requireUsableSocketHome(ok));
  assert.throws(() => requireUsableSocketHome(`${ok}a`), { code: "host_path_too_long" });
  let caught: unknown;
  try { requireUsableSocketHome(`${ok}a`, "PDPP_DATA_DIR"); } catch (error) { caught = error; }
  const message = publicReachabilityError(caught);
  assert.equal(message.code, "host_path_too_long");
  assert.match(message.message, new RegExp(`${ok.length + 1} characters, and the most it can be is ${limit}\\. Set PDPP_DATA_DIR to a shorter folder`));
  assert.equal(message.message.includes(`${ok}a`), true);
});
