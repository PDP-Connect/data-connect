// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Claude's desktop app on DataConnect's own computer: a file instead of an internet address.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectView } from "./connect-page.tsx";
Object.assign(globalThis, { React });
type ViewProps = Parameters<typeof ConnectView>[0];

const LOCAL = { kind: "this-computer", address: "http://localhost:7664", mcpUrl: "http://localhost:7664/mcp" } as const;
const PUBLIC = { kind: "public", address: "https://data.example", mcpUrl: "https://data.example/mcp" } as const;
const view = (props: Partial<ViewProps>) => {
  const html = renderToStaticMarkup(React.createElement(ConnectView, { apps: [], serverAddress: LOCAL, ...props } as ViewProps));
  return new JSDOM(html).window.document.body;
};
const rows = (body: HTMLElement) => [...body.querySelectorAll<HTMLAnchorElement>('a[href^="/connect-an-app?app="]')];
const row = (body: HTMLElement, id: string) => rows(body).find((link) => link.getAttribute("href")?.endsWith(`=${id}`))?.textContent;

test("on DataConnect’s own computer the desktop app stands directly above Claude, and each says where it is used", () => {
  for (const serverAddress of [LOCAL, PUBLIC]) {
    const list = view({ openedHere: true, serverAddress });
    const ids = rows(list).map((link) => link.getAttribute("href")?.split("=")[1]);
    assert.equal(ids.indexOf("claude-desktop"), ids.indexOf("claude") - 1);
    assert.match(row(list, "claude-desktop") ?? "", /On this computer\. Needs no remote access\./);
    assert.match(row(list, "claude") ?? "", /For claude\.ai and your phone\. Needs remote access\./);
  }
});

test("opened anywhere else, the row is not offered, and its page only sends the person to that computer", () => {
  const list = view({ serverAddress: PUBLIC });
  assert.equal(row(list, "claude-desktop"), undefined);
  assert.match(row(list, "claude") ?? "", /On the web\. Needs remote access\./);
  const passwordGate = { status: "missing", returned: false, setPassword: () => {}, checkAgain: () => {} } as const;
  const page = view({ appId: "claude-desktop", passwordGate, serverAddress: PUBLIC });
  assert.match(page.textContent ?? "", /This needs the DataConnect app\. Open this page on the computer where that app runs\. The Claude app must be there too\./);
  assert.doesNotMatch(page.textContent ?? "", /Waiting for|You need the Claude app|Choose a password/);
  assert.equal(page.querySelector('a[href*="mcpb"], a[href*="__desktop"]'), null);
});

test("no step asks for an address, whatever address the server has", () => {
  for (const serverAddress of [LOCAL, PUBLIC, { kind: "unknown" } as const]) {
    const page = view({ appId: "claude-desktop", openedHere: true, serverAddress });
    const steps = [...page.querySelectorAll("h2")].map((title) => title.textContent);
    assert.deepEqual(steps, ["Add DataConnect to Claude", "Choose what Claude may read"], serverAddress.kind);
    assert.doesNotMatch(page.textContent ?? "", /https:\/\/|Server address|remote access/);
    assert.match(page.textContent ?? "", /Waiting for Claude to ask/);
  }
});

test("without a password the file waits: the approval could not be given", () => {
  const passwordGate = { status: "missing", returned: false, setPassword: () => {}, checkAgain: () => {} } as const;
  const page = view({ appId: "claude-desktop", openedHere: true, passwordGate });
  assert.equal(page.querySelector('a[href*="mcpb"], a[href*="__desktop"]'), null);
});
