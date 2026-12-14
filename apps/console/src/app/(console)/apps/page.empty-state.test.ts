// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });

// The real Apps page, with its loaders and heavy groups replaced; the pin is
// whether a full-access row opens its own details for each person.
let admin = true;
mock.module("next/navigation", {
  namedExports: {
    unstable_rethrow: () => {},
    usePathname: () => "/apps",
    useRouter: () => ({ refresh: () => {} }),
    useSearchParams: () => new URLSearchParams(),
  },
});
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => createElement("div", null, children) },
});
mock.module(new URL("../components/page-kinds.tsx", import.meta.url).href, {
  namedExports: { ListPage: ({ action, children }: { action?: React.ReactNode; children: React.ReactNode }) => createElement("div", null, action, children) },
});
mock.module(new URL("../history/server-day.ts", import.meta.url).href, {
  namedExports: { readPersonLanguage: async () => "en-US", readPersonZone: async () => "UTC" },
});
mock.module(new URL("../settings/owner-sessions-data.ts", import.meta.url).href, {
  namedExports: { loadOwnerSessionInventory: async () => ({ isAdmin: admin, bearers: [] }) },
});
mock.module(new URL("./load-apps.ts", import.meta.url).href, {
  namedExports: {
    loadApps: async () => ({ apps: [], approvals: [], clock: Date.now(), connectorDetailsUnavailable: false, sourceNames: new Map() }),
    loadRefusedApp: async () => null,
  },
});
mock.module(new URL("../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    listOwnerIssuedClients: async () => ({
      data: [{ client_id: "key-1", client_name: "Script", active_token_count: 1, created_at: "2026-01-01T00:00:00Z", full_access_tokens: [{ id: "token-1", createdAt: "2026-01-01T00:00:00Z" }] }],
      has_more: false,
    }),
  },
});
mock.module(new URL("./apps-groups.tsx", import.meta.url).href, {
  namedExports: {
    AppsForSource: () => null,
    AppsGroups: ({ fullAccess }: { fullAccess?: { rows: { id: string; title: string; href?: string }[] } }) =>
      createElement("div", null, fullAccess?.rows.map((row) =>
        row.href ? createElement("a", { key: row.id, href: row.href }, row.title) : createElement("span", { key: row.id }, row.title))),
  },
});
mock.module(new URL("./connector-details-notice.tsx", import.meta.url).href, { namedExports: { ConnectorDetailsNotice: () => null } });
mock.module(new URL("./deny-pending-group-action.ts", import.meta.url).href, { namedExports: { denyPendingGroupAction: async () => {} } });
mock.module(new URL("./pending-approval-row.tsx", import.meta.url).href, { namedExports: { PendingApprovalRow: () => null } });
mock.module(new URL("./refusal-status.tsx", import.meta.url).href, { namedExports: { RefusalStatus: () => null } });
mock.module(new URL("../history/day-cut-client.tsx", import.meta.url).href, { namedExports: { DayCut: () => null } });
mock.module(new URL("../components/try-again.tsx", import.meta.url).href, { namedExports: { TryAgain: () => null } });

const APPS_PAGE = fileURLToPath(new URL("./page.tsx", import.meta.url));
const HOME_OVERVIEW = fileURLToPath(new URL("../components/views/standing-overview.tsx", import.meta.url));

// Round 7 (F48): the button keeps one place, the header, in every state.
test("Apps shows one Connect an app button, always in the header", async () => {
  const src = await readFile(APPS_PAGE, "utf8");
  assert.doesNotMatch(src, /actions=\{empty \? undefined/);
  assert.equal(src.match(/Connect an app/g)?.length, 1, "only the header draws the button");
});

test("the empty section says 'now' when an app was removed, 'yet' when none was ever connected", async () => {
  const groups = await readFile(fileURLToPath(new URL("./apps-groups.tsx", import.meta.url)), "utf8");
  assert.match(groups, /No app can read your data \{stopped\.length \? "now" : "yet"\}\./);
});

// First-answer fix brief: Today puts records first; Apps keeps its primary add action.
test("Today uses a quiet Connect an app link while Apps keeps its header button", async () => {
  const home = await readFile(HOME_OVERVIEW, "utf8");
  const apps = await readFile(APPS_PAGE, "utf8");
  assert.match(apps, /<Link className=\{buttonClass\(\{ tone: empty \? "filled" : "outlined" \}\)\} href="\/connect-an-app">/);
  assert.match(home, /<Link href=\{data.appsHref\}>Connect an app<\/Link>/);
});

test("a full-access row opens its own details for admins and members", async () => {
  const { default: Page } = await import("./page.tsx");
  const render = async (isAdmin: boolean) => {
    admin = isAdmin;
    return renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
  };
  const link = /href="\/apps\/full-access-key-1"/;
  const member = await render(false);
  assert.match(member, /Script/);
  assert.match(member, link);
  assert.match(await render(true), link);
});
