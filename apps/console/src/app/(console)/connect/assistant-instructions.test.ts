// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { ASSISTANT_SERVER_NAME, assistantInstructions, claudeCodeCommand, codexCommand } from "./assistant-instructions.ts";

test("all assistant commands use the same server name", () => {
  assert.equal(ASSISTANT_SERVER_NAME, "dataconnect");
  for (const command of [claudeCodeCommand("https://example.test/mcp"), claudeCodeCommand("https://example.test/mcp", "client"), codexCommand("https://example.test/mcp"), codexCommand("https://example.test/mcp", "client")]) {
    assert.ok(command.includes(`'${ASSISTANT_SERVER_NAME}'`));
    assert.ok(!command.includes("pdpp"));
  }
});

const row = (id: string) => assistantInstructions.find((assistant) => assistant.id === id)!;

test("the Claude Code command adds DataConnect for every folder, not only the one it runs in", () => {
  assert.match(claudeCodeCommand("https://example.test/mcp"), / --scope user /);
  assert.match(claudeCodeCommand("https://example.test/mcp", "client"), / --scope user /);
});

test("Codex has its own row, with its command and the sign-in that follows it", () => {
  assert.equal(row("codex").commandForAddress!("https://example.test/mcp"), "codex mcp add 'dataconnect' --url 'https://example.test/mcp'");
  assert.match(row("codex").steps.join(" "), new RegExp(`codex mcp login ${ASSISTANT_SERVER_NAME}”`));
});

test("the Claude link carries the address whole, and no other assistant claims to have one", () => {
  const link = new URL(row("claude").addLinkForAddress!("https://data.example/a?b=c&connectorUrl=https://evil.example"));
  assert.equal(link.origin + link.pathname, "https://claude.ai/customize/connectors");
  assert.deepEqual([...link.searchParams], [
    ["modal", "add-custom-connector"],
    ["connectorName", "DataConnect"],
    ["connectorUrl", "https://data.example/a?b=c&connectorUrl=https://evil.example"],
  ]);
  assert.deepEqual(assistantInstructions.filter((assistant) => assistant.addLinkForAddress).map((assistant) => assistant.id), ["claude"]);
});

test("every assistant on the internet says which plans work; the words claim no more than its help does", () => {
  for (const assistant of assistantInstructions) assert.equal(Boolean(assistant.plans), assistant.runsOn === "internet", assistant.id);
  assert.doesNotMatch(Object.values(row("chatgpt").plans!).join(" "), /Free|Plus|\bPro\b|\bGo\b/, "ChatGPT’s help says nothing about these");
});
