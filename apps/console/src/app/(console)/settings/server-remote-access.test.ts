// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ServerAddress } from "../connect/server-address.ts";
import { ServerRemoteAccess } from "./server-remote-access.tsx";
Object.assign(globalThis, { React });
const cases: ServerAddress[] = [
  { kind: "unknown" },
  { kind: "public", address: "https://maple.example.test", mcpUrl: "https://maple.example.test/mcp" },
  { kind: "this-computer", address: "http://127.0.0.1:18700", mcpUrl: null },
  { kind: "this-computer", address: null, mcpUrl: null },
];
for (const serverAddress of cases) test(`server Remote access displays only reported addresses: ${JSON.stringify(serverAddress)}`, () => {
  const html = renderToStaticMarkup(createElement(ServerRemoteAccess, { serverAddress }));
  if (serverAddress.kind === "unknown") {
    assert.match(html, /DataConnect could not check how this server is reached\./);
    assert.match(html, /Server setup guide/);
    assert.doesNotMatch(html, /DataConnect is reached at|works only on this computer/);
  } else {
    assert.equal(html.includes("DataConnect is reached at"), serverAddress.address !== null);
    if (serverAddress.address) assert.ok(html.includes(serverAddress.address));
    assert.equal(html.includes("works only on this computer"), serverAddress.kind === "this-computer");
    assert.equal(html.includes("Server setup guide"), serverAddress.kind === "this-computer");
  }
  assert.doesNotMatch(html, /Quit and reopen|host_runtime|<details|Code:/);
});
