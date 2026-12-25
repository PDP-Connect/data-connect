// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("Settings groups your account, with its one row for developers, before server-only settings", async () => {
  const src = await readFile(new URL("./page.tsx", import.meta.url), "utf8");
  const account = src.indexOf('label="Your account"');
  const server = src.indexOf('label="This server"');
  assert.ok(account >= 0 && server > account);
  const accountRows = src.slice(account, server);
  assert.match(accountRows, /name="Signed-in devices"/);
  assert.match(accountRows, /href="\/settings\/for-developers"/);
  assert.doesNotMatch(accountRows, /RemoteAccessRow/);
  assert.match(src, /\{canManageServer \? \(\s*<RowGroup label="This server" note="Only admins see this part\."/);
  assert.match(src.slice(account, server), /<AppearanceSetting\s*\/>/);
  assert.match(src.slice(server), /href="\/settings\/troubleshooting"/);
  assert.doesNotMatch(src, /technical="\/settings\/technical"/);
});
