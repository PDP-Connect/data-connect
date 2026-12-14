// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { createRequire } from "node:module";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
// No browser zone has been reported for this render, so the page reads the person's zone from an empty cookie store.
mock.module("next/headers", { namedExports: { headers: async () => new Headers({ "accept-language": "en-US" }), cookies: async () => ({ get: () => undefined }) } });
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });

let failed = true;
let more = false;
const tokens = [
  { client_id: "first", client_name: null, created_at: "2026-12-01T12:00:00Z", active_token_count: 1 },
  { client_id: "second", client_name: null, created_at: "2026-12-02T12:00:00Z", active_token_count: 1 },
];
let data: typeof tokens = [];
mock.module(new URL("../settings/owner-sessions-data.ts", import.meta.url).href, { namedExports: { personMayChangeInstall: async () => true } });
mock.module(new URL("./load-apps.ts", import.meta.url).href, { namedExports: { loadApps: async () => ({ apps: [], approvals: [] }) } });
mock.module(new URL("./deny-pending-group-action.ts", import.meta.url).href, { namedExports: { denyPendingGroupAction: async () => {} } });
mock.module(new URL("../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    listOwnerIssuedClients: () =>
      failed ? Promise.reject(new Error("offline")) : Promise.resolve({ data, has_more: more }),
  },
});
test("unknown key inventory never claims that no app can read data", async () => {
  const { default: Page } = await import("./page.tsx");
  for (const state of ["failed", "paged", "empty"]) {
    failed = state === "failed"; more = state === "paged";
    const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
    if (state === "empty") {
      assert.match(html, /No app can read your data yet/);
      assert.equal([...html.matchAll(/href="\/connect-an-app"/g)].length, 1);
    }
    else { assert.doesNotMatch(html, /No app can read your data yet/); assert.match(html, /role="alert"/); }
  }
});

test("unnamed apps with full access show when each was made", async () => {
  const { default: Page } = await import("./page.tsx");
  failed = false;
  more = false;
  data = tokens;
  const { AppRouterContext } = createRequire(import.meta.url)("next/dist/shared/lib/app-router-context.shared-runtime");
  const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: {} }, await Page({ searchParams: Promise.resolve({}) })));
  const rows = html.split('href="/server-checks/access-for-scripts-and-tools">').slice(1);
  assert.doesNotMatch(html, /No app can read your data yet/);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.includes("Unnamed app")));
  assert.ok(rows[0]?.includes("Made\u00a0Dec\u00a01"));
  assert.ok(rows[1]?.includes("Made\u00a0Dec\u00a02"));
});
