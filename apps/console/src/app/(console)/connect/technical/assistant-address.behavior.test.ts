// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { classifyServerAddress } from "../server-address.ts";

let serverAddress: import("../server-address.ts").ServerAddress = { kind: "unknown" };
const copied = new Map<string, string>();
const clientId = "https://client.example.test/owner's-identity";
mock.module("server-only", { namedExports: {} });
mock.module("@pdpp/operator-ui/components/copy-button", {
  namedExports: {
    CopyButton: ({ ariaLabel, value }: { ariaLabel: string; value: string }) => {
      copied.set(ariaLabel, value);
      return null;
    },
  },
});
mock.module("../actions.ts", {
  namedExports: { createCimdClientIdentityAction() {}, removeCimdIdentityAction() {}, reviewCimdRemovalAction() {} },
});
mock.module("../../components/recordroom-shell-with-palette.tsx", {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => children },
});
mock.module("../../lib/owner-token.ts", {
  namedExports: {
    referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
    ReferenceServerUnreachableError: class extends Error {},
  },
});
mock.module("../../history/server-day.ts", { namedExports: { readPersonLanguage: async () => "en-US" } });
mock.module("../load-server-address.ts", { namedExports: { loadServerAddress: async () => serverAddress } });
mock.module("../../lib/ref-client.ts", {
  namedExports: {
    listAppAccess: async () => ({ data: [] }),
    listCimdClientDocuments: async () => ({ data: [{
      client_id: clientId,
      client_name: "Practice assistant",
      created_at: "2026-11-27T12:00:00.000Z",
      document_id: "practice",
      redirect_uris: [],
    }] }),
  },
});
mock.module("../../apps/load-source-names.ts", {
  namedExports: { loadSourceNames: async () => new Map() },
});

async function renderTechnical() {
  Object.assign(globalThis, { React });
  const { default: ConnectTechnicalPage } = await import("../../connect-an-app/technical/page.tsx");
  const page = await ConnectTechnicalPage({ searchParams: Promise.resolve({}) });
  copied.clear();
  return renderToStaticMarkup(page);
}

test("technical details copy the shown address unchanged in every command", async () => {
  const quotedClient = "'https://client.example.test/owner'\\''s-identity'";
  for (const [address, kind] of [
    ["http://127.0.0.1:17982/mcp", "this-computer"],
    ["http://[::1]:17982/mcp", "this-computer"],
    ["https://data.example.test/safe_path-1~/mcp", "public"],
  ] as const) {
    serverAddress = classifyServerAddress({ mcp_resource: address });
    assert.equal(serverAddress.kind, kind);
    // biome-ignore lint/performance/noAwaitInLoops: The address and copy-button mock are shared across renders.
    const html = await renderTechnical();
    const quoted = `'${address}'`;
    assert.ok(html.includes(`>${address}</code>`));
    assert.equal(html.includes("This address works only on this computer."), kind === "this-computer");
    assert.equal(html.includes("Add custom MCP server"), kind === "public");
    assert.equal(copied.get("Copy Instructions URL"), `${new URL(address).origin}/llms.txt`);
    for (const label of ["Copy Claude Code command", "Copy Claude Code default command"]) {
      assert.equal(copied.get(label), `claude mcp add --transport http --scope user 'dataconnect' ${quoted}`);
    }
    for (const label of ["Copy Codex command", "Copy Codex default command"]) {
      assert.equal(copied.get(label), `codex mcp add 'dataconnect' --url ${quoted}`);
    }
    assert.equal(copied.get("Copy Claude Code CIMD command"), `claude mcp add --transport http --scope user --client-id ${quotedClient} 'dataconnect' ${quoted}`);
    assert.equal(copied.get("Copy Codex CIMD command"), `codex mcp add 'dataconnect' --url ${quoted} --oauth-resource ${quoted} --oauth-client-id ${quotedClient}`);
  }
});

test("technical details explain an unusable Same Wi-Fi address without offering an address or command", async () => {
  serverAddress = classifyServerAddress({ same_wifi_paused: "public_address" });
  const html = await renderTechnical();

  assert.match(html, />Paused</);
  assert.ok(
    html.includes("“Same Wi-Fi only” works only with an address on your own network. The address DataConnect found is not one.")
  );
  assert.doesNotMatch(html, /public address|Add custom MCP server/);
  assert.deepEqual([...copied], []);
});

test("technical details offer no command for unsupported declared addresses", async () => {
  for (const resource of [
    "https://data.example.test/$(id)/mcp",
    "https://data.example.test/`/mcp",
    "https://data.example.test/ /mcp",
    "https://data.example.test/'/mcp",
    "https://data.example.test/;/mcp",
    "https://user@data.example.test/mcp",
    "https://data.example.test/[path]/mcp",
    "https://data.example.test/\\/mcp",
    "https://data.example.test/mcp\n",
  ]) {
    serverAddress = classifyServerAddress({ mcp_resource: resource });
    // biome-ignore lint/performance/noAwaitInLoops: The address and copy-button mock are shared across renders.
    const html = await renderTechnical();
    assert.equal(serverAddress.kind, "unknown", resource);
    assert.ok(html.includes("Server setup guide"), resource);
    assert.ok(html.includes("DataConnect could not check how this server is reached."), resource);
    assert.deepEqual([...copied], [], resource);
  }
});
