// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { ASSISTANT_SERVER_NAME, claudeCodeCommand, codexCommand } from "./assistant-instructions.ts";

test("all assistant commands use the same server name", () => {
  assert.equal(ASSISTANT_SERVER_NAME, "dataconnect");
  for (const command of [claudeCodeCommand("https://example.test/mcp"), claudeCodeCommand("https://example.test/mcp", "client"), codexCommand("https://example.test/mcp"), codexCommand("https://example.test/mcp", "client")]) {
    assert.ok(command.includes(`'${ASSISTANT_SERVER_NAME}'`));
    assert.ok(!command.includes("pdpp"));
  }
});
