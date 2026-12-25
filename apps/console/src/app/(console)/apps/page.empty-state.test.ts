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

// Row 25: the empty Apps box has one next step everywhere: the sentence, then the button.
test("the empty Apps box shows the sentence then a Connect an app button", async () => {
  const src = await readFile(APPS_PAGE, "utf8");
  assert.match(src, /\{NO_APP_CAN_READ_YET\}<\/p>\s*<Link className=\{buttonClass\(\{ tone: "filled" \}\)\} href="\/connect-an-app">Connect an app<\/Link>/);
  const groups = await readFile(fileURLToPath(new URL("./apps-groups.tsx", import.meta.url)), "utf8");
  assert.match(groups, /buttonClass\(\{ tone: "outlined" \}\)\} href="\/connect-an-app">Connect an app<\/Link>/);
  const sourceApps = await readFile(fileURLToPath(new URL("../sources/[connector]/source-apps.tsx", import.meta.url)), "utf8");
  assert.match(sourceApps, /NO_APP_CAN_READ_YET/);
  assert.match(sourceApps, /buttonClass\(\{ tone: "outlined", className: "rr-g-connect-app" \}\)\} href="\/connect-an-app">Connect an app<\/Link>/);
  assert.doesNotMatch(sourceApps, /EmptyRows add=/);
});

test("the source-filtered Apps page offers a button when the source has no apps", async () => {
  const groups = await readFile(new URL("./apps-groups.tsx", import.meta.url), "utf8");
  assert.match(groups, /apps\.length \?[\s\S]*?fullAccessKnown && !fullAccess\.rows\.length \? \(\s*<ConnectAppEmptyState \/>/);
  assert.match(groups, /\{NO_APP_CAN_READ_YET\}<\/p>\s*<Link[^>]+href="\/connect-an-app">Connect an app<\/Link>/);
});

// First-answer fix brief: Home puts records first; Apps keeps its primary add action.
test("Home uses a quiet Connect an app link while Apps keeps its header button", async () => {
  const home = await readFile(HOME_OVERVIEW, "utf8");
  const apps = await readFile(APPS_PAGE, "utf8");
  assert.match(apps, /<Link className=\{buttonClass\(\{ tone: "outlined", className: "[^"]+" \}\)\} href="\/connect-an-app">/);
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
