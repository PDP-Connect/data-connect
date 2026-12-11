// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });

let failed = true;
let more = false;
mock.module(new URL("./load-apps.ts", import.meta.url).href, { namedExports: { loadApps: async () => ({ apps: [], approvals: [] }) } });
mock.module(new URL("./deny-pending-group-action.ts", import.meta.url).href, { namedExports: { denyPendingGroupAction: async () => {} } });
mock.module(new URL("../lib/ref-client.ts", import.meta.url).href, { namedExports: { listOwnerIssuedClients: async () => { if (failed) throw Error("offline"); return { data: [], has_more: more }; } } });
test("unknown key inventory never claims that no app can read data", async () => {
  const { default: Page } = await import("./page.tsx");
  for (const state of ["failed", "paged", "empty"]) {
    failed = state === "failed"; more = state === "paged";
    const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
    if (state === "empty") assert.match(html, /No app can read your data yet/);
    else { assert.doesNotMatch(html, /No app can read your data yet/); assert.match(html, /role="alert"/); }
  }
});
