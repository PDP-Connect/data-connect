// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { claudeCode, installed, ynab } from "./add-flow-fixtures.ts";
import { EARLY_FEATURES_OFF } from "../../lib/early-feature-flags.ts";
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
  namedExports: { RetrySourceSetup: () => React.createElement("button", { type: "button" }, "Check again") },
});
mock.module("./getting-ready.tsx", {
  namedExports: { GettingReady: () => React.createElement("div", { "data-testid": "getting-ready" }) },
});
const page = (async () => {
  const appConfig = await import("../../lib/app-config-client.ts");
  mock.module("../../lib/app-config-client.ts", {
    namedExports: { ...appConfig, readEarlyFeatures: async () => EARLY_FEATURES_OFF },
  });
  return import("../../data-sources/add/[connector]/page.tsx");
})();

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
  assert.match(html, /check whether [^<]+ can be added/);
  assert.match(html, /<button[^>]*>Check again<\/button>/);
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
  assert.match(html, /check whether [^<]+ can be added/);
  assert.match(html, /<button[^>]*>Check again<\/button>/);
  assert.doesNotMatch(html, /version of DataConnect/);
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
  assert.match(html, /check whether YNAB can be added/);
  assert.match(html, /<button[^>]*>Check again<\/button>/);
  assert.doesNotMatch(html, /href="\/data-sources\/add\/ynab"/);
});

test("a ready setup plan opens the source’s sign-in route", async () => {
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

test("provider settings blocked on this server link to the settings form and a new check", async () => {
  read = transientRead({
    catalog: [{
      ...ynab,
      deploymentReadiness: { blockers: [], guidance: null, state: "needs_config" },
      disposition: "provider_auth_deployment_blocked",
      setupModality: "provider_authorization",
    }],
    catalogTransientlyUnavailable: false,
  });
  const { default: ConnectServicePage } = await page;
  const html = renderToStaticMarkup(await ConnectServicePage({ params: Promise.resolve({ connector: "ynab" }) }));
  assert.match(html, /Sign-in for YNAB needs to be set up on this server\./);
  assert.match(html, /href="\/server-checks\/sign-in-apps-for-data-sources"[^>]*>Open sign-in settings/);
  assert.match(html, />Check again</);
});

test("an ordinary direct link to an otherwise ready development service shows a plain refusal", async () => {
  read = transientRead({ catalog: [{ ...ynab, publicTier: "development" }], catalogTransientlyUnavailable: false });
  const { default: ConnectServicePage } = await page;
  const html = renderToStaticMarkup(await ConnectServicePage({ params: Promise.resolve({ connector: "ynab" }) }));
  assert.match(html, /YNAB is still in testing here\./);
  assert.match(html, /Choose another data source/);
  assert.doesNotMatch(html, /getting-ready/);
});

test("when the server cannot store keys, a person who is not confirmed to run it is told whom to ask, with no setup steps", async () => {
  read = transientRead({
    catalog: [ynab],
    catalogTransientlyUnavailable: false,
    keyStorage: { settings: ["PDPP_CREDENTIAL_ENCRYPTION_KEY_FILE"], state: "needs_config" },
  });
  const { default: ConnectServicePage } = await page;
  const html = renderToStaticMarkup(await ConnectServicePage({ params: Promise.resolve({ connector: "ynab" }) }));
  assert.match(html, /This server is not set up to store sign-in keys yet\. Ask an admin\./);
  assert.doesNotMatch(html, /PDPP_CREDENTIAL_ENCRYPTION_KEY_FILE|Open setup guide/);
});

test("when the server cannot store keys, the direct setup page keeps the service and shows the missing setting", async () => {
  read = transientRead({
    catalog: [ynab],
    catalogTransientlyUnavailable: false,
    keyStorage: { settings: ["PDPP_CREDENTIAL_ENCRYPTION_KEY_FILE"], state: "needs_config", youRunThisServer: true },
  });
  const { default: ConnectServicePage } = await page;
  const html = renderToStaticMarkup(await ConnectServicePage({ params: Promise.resolve({ connector: "ynab" }) }));
  assert.match(html, /This server is not set up to store sign-in keys yet\./);
  // The setting name sits behind "Technical details".
  assert.match(html, /<details[^>]*><summary>Technical details<\/summary>.*PDPP_CREDENTIAL_ENCRYPTION_KEY_FILE/);
  assert.doesNotMatch(html.split("<details")[0] ?? "", /PDPP_CREDENTIAL_ENCRYPTION_KEY_FILE/);
  assert.match(html, /Open setup guide/);
  assert.match(html, />Check again</);
});

test("a malformed source address shows the unavailable recovery", async () => {
  const { default: ConnectServicePage } = await page;
  const html = renderToStaticMarkup(await ConnectServicePage({ params: Promise.resolve({ connector: "%broken" }) }));
  assert.match(html, /This version of DataConnect can’t add this data source/);
  assert.match(html, /Choose another/);
});

test("a direct link to a source on the person's own computer opens its setup without a switch; one in development is refused", async () => {
  const { default: ConnectServicePage } = await page;
  const open = async (publicTier: "supported" | "development") => {
    read = transientRead({ catalog: [{ ...claudeCode, publicTier }], catalogTransientlyUnavailable: false });
    return renderToStaticMarkup(await ConnectServicePage({ params: Promise.resolve({ connector: "claude-code" }) }));
  };
  const released = await open("supported");
  assert.match(released, /data-testid="(?:getting-ready|program-connect)"/);
  assert.doesNotMatch(released, /Early features|still in testing/);
  const development = await open("development");
  assert.match(development, /Claude Code is still in testing here\./);
  assert.doesNotMatch(development, /data-testid="(?:getting-ready|program-connect)"/);
});
