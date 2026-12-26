// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Claude's desktop app is added with a file, from DataConnect's app on a Mac. Anywhere else no page offers it or names it.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectView } from "../connect/connect-page.tsx";

Object.assign(globalThis, { React });
let home = "desktop";
/** Where DataConnect runs. */
const runsOn = (kind: "desktop" | "server", platform: string) => {
  home = kind;
  Object.assign(process.env, { PDPP_DESKTOP_PLATFORM: platform, PDPP_MANAGED_DESKTOP_HOST: kind === "desktop" ? "1" : "0" });
};
let host = "localhost:7664";
const local = (path: string, namedExports: object) => mock.module(new URL(path, import.meta.url).href, { namedExports });
mock.module("next/headers", { namedExports: { headers: async () => new Headers({ host }) } });
local("../lib/owner-token.ts", { getAsInternalUrl: () => "http://as.internal", referenceFetch: fetch });
local("../components/recordroom-shell-with-palette.tsx", { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => children });
local("../settings/remote-access-setting.tsx", { RemoteAccessSetting: () => null });
local("../settings/owner-password-first-setup-actions.ts", { requestOwnerPasswordWindowAction: async () => ({ ok: true }) });
local("../sources/add/data-home.ts", { dataHome: () => home });
local("../history/server-day.ts", { readPersonZone: async () => "UTC" });
local("../connect/load-connect.ts", { loadConnect: async () => ({}) });
type ViewProps = Parameters<typeof ConnectView>[0];
// The live wrapper only refreshes what the view shows.
local("../connect/refresh-connect.tsx", {
  RefreshConnect: ({ appId, openedHere }: { appId?: string; openedHere: boolean }) =>
    React.createElement(ConnectView, { apps: [], appId, openedHere, serverAddress: { kind: "this-computer", address: "http://localhost:7664", mcpUrl: "http://localhost:7664/mcp" } } as ViewProps),
});
const page = async (app?: string) => {
  const { default: ConnectPage } = await import("./page.tsx");
  return renderToStaticMarkup(await ConnectPage({ searchParams: Promise.resolve(app ? { app } : {}) }));
};
const THE_WAY = /Claude desktop app|claude-desktop|Add to Claude|Download for Claude|mcpb|__desktop/;

test("on Windows, on Linux and on a server: neither the list nor the way's own address names it", async () => {
  for (const [kind, platform] of [["desktop", "win32"], ["desktop", "linux"], ["server", "darwin"], ["server", "linux"]] as const) {
    runsOn(kind, platform);
    for (const html of [await page(), await page("claude-desktop")]) {
      assert.match(html, /Choose the assistant you use/);
      assert.doesNotMatch(html, THE_WAY);
    }
  }
});

test("in the DataConnect app on a Mac: the list has the row, and its page has the file", async () => {
  runsOn("desktop", "darwin");
  assert.match(await page(), /Claude desktop app/);
  const html = await page("claude-desktop");
  assert.match(html, /DataConnect\.mcpb/);
  assert.match(html, /Removing the extension in Claude does not end it/);
});

test("DataConnect on a Mac, opened from another device: no row and no file, and the page says what it needs", async () => {
  runsOn("desktop", "darwin");
  host = "192.168.1.5:7664";
  assert.doesNotMatch(await page(), THE_WAY);
  const html = await page("claude-desktop");
  assert.match(html, /This needs the DataConnect app\. Open this page on the computer where that app runs\./);
  assert.doesNotMatch(html, /mcpb|__desktop/);
});
