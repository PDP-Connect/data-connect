// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assistantInstructions } from "./assistant-instructions.ts";
const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
test("menu names have one dated source and use the researched current menus", () => {
  assert.equal(assistantInstructions.length, 6);
  assert.match(assistantInstructions[0]!.steps.join(" "), /Plugins.*Add custom MCP server/);
  assert.match(assistantInstructions.find((row) => row.id === "claude")!.steps.join(" "), /Customize.*Connectors.*Add custom connector/);
  for (const row of assistantInstructions) assert.match(row.checkedAt, /^2026-1[12]-/);
});
test("Connect uses the complete app list and warns before copying a private address", () => {
  assert.match(read("./load-connect.ts"), /loadApps/);
  const source = read("./connect-page.tsx");
  // First-answer brief B: assistant-specific address gating replaces the shared address group.
  assert.ok(source.indexOf("assistantNeedsAddressKind(assistant.id, serverAddress.kind)") < source.indexOf('label="Server address"'));
  assert.doesNotMatch(source, /<details|AppAccessList/);
  assert.match(source, /Waiting for/);
});

test("copy-paste setup uses the public origin and never an owner credential", async () => {
  const React = await import("react");
  Object.assign(globalThis, { React });
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { ConnectView } = await import("./connect-page.tsx");
  const html = renderToStaticMarkup(
    React.createElement(ConnectView, { serverAddress: { kind: "public", address: "https://public.example", mcpUrl: "https://public.example/mcp" }, apps: [], appId: "claude-code" }),
  );
  assert.match(html, /https:\/\/public.example/);
  assert.doesNotMatch(html, /Bearer|owner_token|Authorization|sk-live/i);
  assert.match(read("./load-connect.ts"), /loadServerAddress\(\)/);
  assert.doesNotMatch(read("./load-connect.ts") + read("../connect-an-app/technical/page.tsx"), /getReferencePublicOrigin/);
});

test("technical connection details explain scoped access and fold owner credentials", () => {
  const source = read("../connect-an-app/technical/page.tsx");
  const connections = source.indexOf('<Section title="Connection details">');
  assert.ok(connections >= 0);
  const details = source.slice(source.lastIndexOf("<details", connections), source.indexOf("</details>", connections));
  assert.ok(details.includes("Technical details"));
  assert.ok(details.includes("That flow returns a scoped client token, never the owner bearer."));
  assert.ok(details.includes('<Section title="Owner credentials">'));
});
