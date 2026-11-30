// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { installed, ynab } from "./add-flow-fixtures.ts";
import type { AddSourceCatalogRead } from "./add-source-catalog-read.ts";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("../../components/recordroom-shell-with-palette.tsx", {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) },
});
let read: AddSourceCatalogRead;
mock.module("./add-source-catalog-read.ts", {
  namedExports: {
    readAddSourceCatalog: async () => read,
    findCatalogEntry: (value: AddSourceCatalogRead, key: string) =>
      value.catalog.find((entry) => entry.connectorKey === key) ?? null,
  },
});
mock.module("./retry-source-setup.tsx", {
  namedExports: { RetrySourceSetup: () => React.createElement("button", { type: "button" }, "Try again") },
});
mock.module("./getting-ready.tsx", {
  namedExports: { GettingReady: () => React.createElement("div", { "data-testid": "getting-ready" }) },
});
const page = import("./[connector]/page.tsx");

function transientRead(overrides: Partial<AddSourceCatalogRead>): AddSourceCatalogRead {
  return {
    catalog: [],
    catalogNotFresh: null,
    catalogTransientlyUnavailable: true,
    existingAccountsUnavailable: false,
    existingConnectionCounts: {},
    existingConnectionIds: {},
    lifecycleFor: () => ({ catalog: null, installed: null }),
    ...overrides,
  };
}

test("connect page offers retry on the same service when the catalog is unavailable", async () => {
  read = transientRead({ catalog: [ynab] });
  const { default: ConnectServicePage } = await page;
  const html = renderToStaticMarkup(await ConnectServicePage({ params: Promise.resolve({ connector: "ynab" }) }));
  assert.match(html, /check for new services/);
  assert.match(html, /href="\/sources\/add\/ynab"[^>]*>Try again/);
  assert.doesNotMatch(html, /data-testid="getting-ready"/);
});

test("connect page waits for an installed service to register despite a transient catalog", async () => {
  read = transientRead({ catalog: [{ ...ynab, registrationStatus: undefined }], lifecycleFor: () => installed("ynab") });
  const { default: ConnectServicePage } = await page;
  const html = renderToStaticMarkup(await ConnectServicePage({ params: Promise.resolve({ connector: "ynab" }) }));
  assert.match(html, /data-testid="getting-ready"/);
  assert.doesNotMatch(html, /check for new services/);
});

test("connect page offers retry, not cannot-add, for a service missing from a transient catalog read", async () => {
  read = transientRead({ catalog: [ynab] });
  const { default: ConnectServicePage } = await page;
  const html = renderToStaticMarkup(await ConnectServicePage({ params: Promise.resolve({ connector: "claude-code" }) }));
  assert.match(html, /check for new services/);
  assert.match(html, /href="\/sources\/add\/claude-code"[^>]*>Try again/);
  assert.doesNotMatch(html, /data-testid="cannot-be-added-here"/);
});


test("an unchecked setup plan offers a button that retries this source check", async () => {
  read = transientRead({
    catalog: [{
      ...ynab,
      deploymentReadiness: { blockers: [], guidance: null, reason: "settings_read_failed", state: "unchecked" },
    }],
  });
  const { default: ConnectServicePage } = await page;
  const html = renderToStaticMarkup(await ConnectServicePage({ params: Promise.resolve({ connector: "ynab" }) }));
  assert.match(html, /check this source&#x27;s setup/);
  assert.match(html, /<button[^>]*>Try again<\/button>/);
  assert.doesNotMatch(html, /href="\/sources\/add\/ynab"/);
});

test("a ready setup plan opens the source's sign-in route", async () => {
  read = transientRead({
    catalog: [{ ...ynab, deploymentReadiness: { blockers: [], guidance: null, state: "ready" } }],
    catalogTransientlyUnavailable: false,
  });
  const { default: ConnectServicePage } = await page;
  await assert.rejects(
    ConnectServicePage({ params: Promise.resolve({ connector: "ynab" }) }),
    (error: Error & { digest?: string }) => error.digest?.includes("/connect/static-secret/ynab") === true,
  );
});
