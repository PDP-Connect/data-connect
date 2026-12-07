// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { loopbackReturnPath } from "../lib/app-access.ts";
test("local sign-in path omits the origin, ephemeral port, query and fragment, and rejects ambiguous returns", () => {
  const localhost = "http://127.0.0.1:49153/callback/codex?discard=fixture#discard";
  assert.equal(loopbackReturnPath([localhost, "https://[::1]:49701/callback/codex"]), "/callback/codex");
  assert.equal(loopbackReturnPath([localhost, "http://127.0.0.1:49153/callback/other"]), null);
  assert.equal(loopbackReturnPath([localhost, "https://example.test/callback/codex"]), null);
  assert.equal(loopbackReturnPath(["myapp://localhost/callback/codex"]), null);
  assert.equal(loopbackReturnPath(["http://127.0.0.1.example.test/callback/codex"]), null);
  assert.equal(loopbackReturnPath(null), null);
});
