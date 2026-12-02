// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

let serverAddress: import("../server-address.ts").ServerAddress = { kind: "unknown" };
mock.module("server-only", { namedExports: {} });
mock.module("../actions.ts", {
  namedExports: { createCimdClientIdentityAction() {}, deleteCimdClientIdentityAction() {} },
});
mock.module("../../components/recordroom-shell-with-palette.tsx", {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => children },
});
mock.module("../../lib/owner-token.ts", {
  namedExports: {
    ReferenceServerUnreachableError: class extends Error {},
  },
});
mock.module("../load-server-address.ts", { namedExports: { loadServerAddress: async () => serverAddress } });
mock.module("../../lib/ref-client.ts", {
  namedExports: {
    listAppAccess: async () => ({ data: [] }),
    listCimdClientDocuments: async () => ({ data: [{
      client_id: "https://client.example.test/identity",
      client_name: "Practice assistant",
      created_at: "2026-11-27T12:00:00.000Z",
      document_id: "practice",
      redirect_uris: [],
    }] }),
  },
});
mock.module("../../grants/load-source-names.ts", {
  namedExports: { loadSourceNames: async () => new Map() },
});

test("technical details use the selected address for the plain and registered-client commands", async () => {
  Object.assign(globalThis, { React });
  const { default: ConnectTechnicalPage } = await import("./page.tsx");
  const render = async () => renderToStaticMarkup(await ConnectTechnicalPage({ searchParams: Promise.resolve({}) }));
  serverAddress = { kind: "this-computer", address: "http://[::1]:17982", mcpUrl: "http://[::1]:17982/mcp" };
  const local = await render();
  assert.ok(local.includes("This address works only on this computer."));
  assert.ok(local.includes("http://[::1]:17982/mcp"));
  assert.doesNotMatch(local, /Add a custom app and paste/);
  serverAddress = { kind: "public", address: "https://data.example.test", mcpUrl: "https://data.example.test/mcp" };
  const remote = await render();
  assert.match(remote, /claude mcp add --transport http pdpp https:\/\/data\.example\.test\/mcp/);
  assert.match(remote, /codex mcp add pdpp --url https:\/\/data\.example\.test\/mcp/);
  assert.match(remote, /https:\/\/data\.example\.test\/llms\.txt/);
  assert.match(remote, /--oauth-resource https:\/\/data\.example\.test\/mcp/);
  assert.match(remote, /--client-id https:\/\/client\.example\.test\/identity pdpp https:\/\/data\.example\.test\/mcp/);
  assert.doesNotMatch(remote, /only on this computer/);
  serverAddress = { kind: "unknown" };
  const unknown = await render();
  assert.match(unknown, /DataConnect could not check how this server is reached\./);
  assert.match(unknown, /Server setup guide/);
  assert.doesNotMatch(unknown, /data\.example\.test|17982|mcp add|Instructions URL|Copy this address/);
});
