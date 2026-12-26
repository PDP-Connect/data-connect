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

mock.module(new URL("./[grantId]/load-recent-reading.ts", import.meta.url).href, {
  namedExports: { loadRecentReading: async () => undefined },
});
let admin = true;
let failed = true;
let more = false;
let apps: import("./app-access.ts").AppAccess[] = [];
let bearers: import("../settings/owner-sessions-data.ts").OwnerBearerView[] = [];
const tokens = [
  { client_id: "first", client_name: null, created_at: "2026-12-01T12:00:00Z", active_token_count: 1 },
  { client_id: "second", client_name: null, created_at: "2026-12-02T12:00:00Z", active_token_count: 1 },
];
let data: import("../lib/ref-client.ts").OwnerIssuedClient[] = [];
mock.module(new URL("../settings/owner-sessions-data.ts", import.meta.url).href, { namedExports: { loadOwnerSessionInventory: async () => ({ isAdmin: admin, bearers }) } });
mock.module(new URL("./load-apps.ts", import.meta.url).href, { namedExports: { loadApps: async () => ({ apps, approvals: [], sourceNames: new Map([["member-archive", "Archive"]]) }) } });
mock.module(new URL("./deny-pending-group-action.ts", import.meta.url).href, { namedExports: { denyPendingGroupAction: async () => {} } });
mock.module(new URL("../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    listAppAccess: () => Promise.resolve({ data: [] }),
    listOwnerIssuedClients: () =>
      failed ? Promise.reject(new Error("offline")) : Promise.resolve({ data, has_more: more }),
  },
});
async function renderAppDetail(grantId: string) {
  const { default: Page } = await import("./[grantId]/page.tsx");
  const { AppRouterContext } = createRequire(import.meta.url)("next/dist/shared/lib/app-router-context.shared-runtime");
  const detail = await Page({ params: Promise.resolve({ grantId }), searchParams: Promise.resolve({}) });
  return renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: {} }, detail));
}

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
  data = tokens.map((token) => ({
    ...token,
    full_access_tokens: [{ id: token.client_id, createdAt: token.created_at }],
  }));
  const { AppRouterContext } = createRequire(import.meta.url)("next/dist/shared/lib/app-router-context.shared-runtime");
  const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: {} }, await Page({ searchParams: Promise.resolve({}) })));
  const rows = html.split(/href="\/apps\/full-access-(?:first|second)">/).slice(1);
  assert.doesNotMatch(html, /No app can read your data yet/);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.includes("Unnamed app")));
  assert.ok(rows[0]?.includes("Made\u00a0Dec\u00a01"));
  assert.ok(rows[1]?.includes("Made\u00a0Dec\u00a02"));
});

function memberWithApproval() {
  const registration = {
    client_id: "public-client", client_name: "Practice Assistant", created_at: "2026-12-01T12:00:00Z",
    active_token_count: 1, full_access_tokens: [],
  };
  admin = false;
  failed = false;
  data = [registration];
  bearers = [{
    id: "sync-runtime-revoke-handle", clientId: "dataconnect-connector-runtime", label: "DataConnect connector runtime", internal: true,
    createdAt: registration.created_at, expiresAt: null,
  }];
  apps = [{
    clientIds: [registration.client_id], expiresAt: null, grantIds: ["member-grant"], hrefId: "member-grant",
    lastRead: new Date().toISOString(), name: registration.client_name, place: "this computer", since: null,
    sourceAccess: [{
      source: { kind: "connector", id: "archive", connector_id: "archive", connection_id: "member-archive" },
      name: "Personal archive", kinds: ["records"], in_force: true, first_issued_at: registration.created_at,
      expires_at: null, stopped_at: null, stopped_reason: null, last_read_at: null,
      grant_ids: ["member-grant"], active_grant_ids: ["member-grant"], package_ids: [],
    }],
    sources: ["Personal archive"], state: "reading", status: null, stoppedAt: null,
    stoppedReason: null, verified: false, verifiedHost: null,
  }];
}

test("a member's scoped approval appears once and opens its details", async () => {
  const { default: Page } = await import("./page.tsx");
  const { AppRouterContext } = createRequire(import.meta.url)("next/dist/shared/lib/app-router-context.shared-runtime");
  memberWithApproval();
  const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: {} }, await Page({ searchParams: Promise.resolve({}) })));
  assert.doesNotMatch(html, /Full access|Can read everything|Practice Assistant on this computer/);
  assert.match(html, /Can read your data/);
  assert.equal([...html.matchAll(/href="\/apps\/member-grant"/g)].length, 1);
  assert.doesNotMatch(await renderAppDetail("member-grant"), /Can read everything/);
});

test("DataConnect’s own pages come last, as no app: nothing to open, nothing to remove", async () => {
  const { default: Page } = await import("./page.tsx");
  const { loadFullAccess } = await import("./full-access.ts");
  const { AppRouterContext } = createRequire(import.meta.url)("next/dist/shared/lib/app-router-context.shared-runtime");
  const render = async (query: Record<string, string> = {}) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: {} }, await Page({ searchParams: Promise.resolve(query) })));
  memberWithApproval();
  const own = { id: "own-pages-handle", clientId: "dataconnect-console", label: "DataConnect console", createdAt: "2026-12-01T12:00:00Z", expiresAt: null, ownPages: true as const };
  bearers = [own];
  const html = await render();
  const row = html.slice(html.indexOf("DataConnect’s own pages"), html.indexOf("<footer"));
  assert.ok(html.indexOf("member-grant") < html.indexOf("DataConnect’s own pages"));
  assert.match(row, /Can read everything · Part of DataConnect, so they can’t be removed here/);
  assert.doesNotMatch(row, /href=|<button/);
  assert.doesNotMatch(html, /full-access-dataconnect-console|DataConnect console|Script or tool/);
  assert.deepEqual((await loadFullAccess()).apps, [], "it is not counted as an app with full access");
  assert.doesNotMatch(await render({ source: "member-archive" }), /own pages/);
  // With no app at all, the page still says so.
  apps = []; data = [];
  const alone = await render();
  assert.match(alone, /No app can read your data yet/);
  assert.match(alone, /DataConnect’s own pages/);
  bearers = [];
  assert.doesNotMatch(await render(), /own pages/);
});

test("a key that the server did not mark is an app that can be removed", async () => {
  const { default: Page } = await import("./page.tsx");
  const { AppRouterContext } = createRequire(import.meta.url)("next/dist/shared/lib/app-router-context.shared-runtime");
  memberWithApproval();
  bearers.push({
    id: "console-revoke-handle", clientId: "dataconnect-console", label: "DataConnect console",
    createdAt: "2026-12-01T12:00:00Z", expiresAt: null,
  });
  const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: {} }, await Page({ searchParams: Promise.resolve({}) })));
  assert.match(html, /href="\/apps\/full-access-dataconnect-console"/);
  assert.equal([...html.matchAll(/href="\/apps\/member-grant"/g)].length, 1);
  assert.equal([...html.matchAll(/Can read everything/g)].length, 1);
  assert.doesNotMatch(await renderAppDetail("member-grant"), /Can read everything/);
});

test("both kinds of access to a member’s data share one linked row", async () => {
  const { default: Page } = await import("./page.tsx");
  const { AppRouterContext } = createRequire(import.meta.url)("next/dist/shared/lib/app-router-context.shared-runtime");
  memberWithApproval();
  data = data.map((registration) => ({
    ...registration,
    full_access_tokens: [{ id: "bearer-revoke-handle", createdAt: registration.created_at }],
  }));
  const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: {} }, await Page({ searchParams: Promise.resolve({}) })));
  assert.match(html, /Full access/);
  assert.match(html, /Script or tool · Can read everything/);
  assert.doesNotMatch(html, /Can read your data|No app can read your data/);
  assert.equal([...html.matchAll(/href="\/apps\/member-grant"/g)].length, 1);
});

test("an earlier approval for a verified app still shows its full access", async () => {
  memberWithApproval();
  const [earlier] = apps;
  assert.ok(earlier);
  const identity = { presentationIdentity: "practice assistant|https://verified.example", verified: true, verifiedHost: "verified.example" };
  const latest = { ...earlier, ...identity, clientIds: ["later-client"], hrefId: "later-grant", grantIds: ["later-grant"], lastRead: "2026-12-08T00:00:00Z", since: "2026-12-02T00:00:00Z" };
  apps = [{ ...earlier, ...identity, lastRead: null, since: "2026-12-01T00:00:00Z" }, latest];
  data.push({
    client_id: "later-client", client_name: latest.name, created_at: latest.since, active_token_count: 1,
    full_access_tokens: [{ id: "later-revoke-handle", createdAt: latest.since }],
  });
  const html = await renderAppDetail(earlier.hrefId);
  assert.match(html, /Can read everything/);
  assert.match(html, /Remove approved access/);

  const { default: ListPage } = await import("./page.tsx");
  const { AppRouterContext } = createRequire(import.meta.url)("next/dist/shared/lib/app-router-context.shared-runtime");
  apps = apps.map((app) => app.hrefId === earlier.hrefId ? { ...app, state: "stopped" } : app);
  data = [{
    client_id: earlier.clientIds[0]!, client_name: earlier.name, created_at: latest.since, active_token_count: 1,
    full_access_tokens: [{ id: "earlier-revoke-handle", createdAt: latest.since }],
  }];
  const list = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: {} }, await ListPage({ searchParams: Promise.resolve({}) })));
  assert.match(list, /href="\/apps\/later-grant"/);
  assert.doesNotMatch(list, /href="\/apps\/full-access-|Can read your data/);
});

test("the app detail shows when it could only check the approval", async () => {
  memberWithApproval();
  failed = true;
  const html = await renderAppDetail("member-grant");
  assert.match(html, /role="alert"/);
  assert.match(html, /Remove approved access/);
  assert.doesNotMatch(html, /Can read everything/);
});

test("an external full-access bearer stays visible even with a first-party client ID", async () => {
  const { default: Page } = await import("./page.tsx");
  const { AppRouterContext } = createRequire(import.meta.url)("next/dist/shared/lib/app-router-context.shared-runtime");
  memberWithApproval();
  const [internal] = bearers;
  assert.ok(internal);
  bearers = [internal, {
    id: "external-revoke-handle", clientId: "dataconnect-connector-runtime", label: internal.label,
    createdAt: internal.createdAt, expiresAt: internal.expiresAt,
  }];
  const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: {} }, await Page({ searchParams: Promise.resolve({}) })));
  assert.match(html, /href="\/apps\/full-access-dataconnect-connector-runtime"/);
  assert.match(html, /Can read everything/);
  assert.match(html, /href="\/apps\/member-grant"/);
});

test("a verified app with only ended approvals still appears once when it holds full access", async () => {
  const { default: Page } = await import("./page.tsx");
  const { AppRouterContext } = createRequire(import.meta.url)("next/dist/shared/lib/app-router-context.shared-runtime");
  memberWithApproval();
  admin = true;
  const [app] = apps;
  assert.ok(app);
  const ended = { ...app, state: "stopped" as const, presentationIdentity: "verified app|https://verified.example" };
  apps = [
    ended,
    { ...ended, clientIds: ["sibling-client"], hrefId: "sibling-grant", grantIds: ["sibling-grant"] },
  ];
  data = data.map((registration) => ({
    ...registration,
    full_access_tokens: [{ id: "bearer-revoke-handle", createdAt: registration.created_at }],
  }));
  const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: {} }, await Page({ searchParams: Promise.resolve({}) })));
  assert.equal([...html.matchAll(/Can read everything/g)].length, 1);
  assert.doesNotMatch(html, /No longer have access/);
  assert.match(await renderAppDetail("sibling-grant"), /Can read everything/);
});

test("a full-access detail shows Try again when its bearer inventory is unavailable", async () => {
  memberWithApproval();
  failed = true;
  const html = await renderAppDetail("full-access-hidden-until-read");
  assert.match(html, /Couldn’t check all full-access apps/);
  assert.match(html, /Try again/);
  assert.doesNotMatch(html, /Can read everything/);
});

test("a member can see a legacy owner key whose provenance is unknown", async () => {
  const { default: Page } = await import("./page.tsx");
  const { AppRouterContext } = createRequire(import.meta.url)("next/dist/shared/lib/app-router-context.shared-runtime");
  memberWithApproval();
  bearers.push({
    id: "legacy-revoke-handle", clientId: "pdpp-polyfill-owner-bootstrap", label: "You (owner key)",
    createdAt: "2026-12-01T12:00:00Z", expiresAt: null,
  });
  const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: {} }, await Page({ searchParams: Promise.resolve({}) })));
  assert.match(html, /You \(owner key\)/);
  assert.match(html, /Can read everything/);
});
