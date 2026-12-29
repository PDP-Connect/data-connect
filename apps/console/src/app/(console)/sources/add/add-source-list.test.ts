// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { before } from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { JSDOM } from "jsdom";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildOwnerConnectorCatalog, type OwnerConnectorTemplateLike } from "../../lib/connection-catalog.ts";
import { KeyConnectBody } from "./connect-bodies.tsx";
import { EarlyFeaturesProvider } from "../../lib/early-features-context.tsx";
import { amazon, chase, claudeCode, installed, ynab } from "./add-flow-fixtures.ts";
import { buildAddSourceList } from "./add-source-list-model.ts";
let AddSourceList: typeof import("./add-source-list.tsx").AddSourceList;
before(async () => {
  ({ AddSourceList } = await import("./add-source-list.tsx"));
});

function withEarly(element: React.ReactElement, developmentSources: boolean): React.ReactElement {
  return React.createElement(EarlyFeaturesProvider, {
    flags: { chat: false, developmentSources }, children: element,
  });
}
function renderWithEarly(element: React.ReactElement): string {
  return renderToStaticMarkup(withEarly(element, true));
}

Object.assign(globalThis, { React });

const SIGN_IN_SETTINGS_LINK = /href="\/server-checks\/sign-in-apps-for-data-sources"[^>]*>Open sign-in settings/;
const BACK_TO_SOURCES_LINK = /href="\/data-sources"[^>]*>Back to Data sources/;

const practiceSource = "practice-archive";
const practiceName = "Practice Archive";
const reviewLine = "You added this data source yourself. DataConnect has not checked it.";
// Read without the admin projection (no removal offered): the server does not say who added it.
const adminAddedLine = "An admin added this kind of data source to this server. It is not from DataConnect’s own list.";
const unknownLine = "DataConnect has not checked this data source.";
const revision = `sha256:${"a".repeat(64)}`;

function renderDefinition(origin: OwnerConnectorTemplateLike["definition_origin"], removal: OwnerConnectorTemplateLike["definition_removal"], definitionRevision: string | null = revision) {
  const lifecycle = installed(practiceSource);
  assert.ok(lifecycle.catalog);
  const catalog = buildOwnerConnectorCatalog(
    [{ connector_id: practiceSource, display_name: practiceName }],
    [{
      connector_id: practiceSource,
      connector_modality: "api_network",
      definition_origin: origin ?? null,
      definition_removal: removal ?? null,
      definition_revision: definitionRevision,
      display_name: practiceName,
      public_listing: { tier: "supported" },
      registration_status: "registered",
      setup_plan: {
        catalog_disposition: "static_secret_connect",
        deployment_readiness: { blockers: [], guidance: null, state: "ready" },
        next_step_kind: "capture_static_secret",
        owner_actionable: true,
        setup_modality: "static_secret",
        support_state: "supported",
      },
      supported_actions: [{ family: "initiate_connection", method: "POST", status: "supported", url: "/practice" }],
    }],
    [{ ...lifecycle.catalog, display_name: practiceName }],
  );
  const entry = catalog.find((candidate) => candidate.connectorKey === practiceSource);
  assert.ok(entry, "the exact registered definition is the row the real catalogue returns");
  const picker = buildAddSourceList({
    catalog,
    catalogTransientlyUnavailable: false,
    existingAccountsUnavailable: false,
    existingConnectionIds: {},
    lifecycleFor: () => lifecycle,
  });
  const rowHtml = renderToStaticMarkup(React.createElement(
    AppRouterContext.Provider,
    { value: { refresh: () => undefined } as never },
    React.createElement(AddSourceList, { model: picker, query: practiceName }),
  ));
  const setupHtml = renderToStaticMarkup(React.createElement(KeyConnectBody, {
    action: () => undefined,
    blockers: [],
    credentialKind: "api_key",
    fields: [],
    helpUrl: null,
    keyIsOptional: false,
    mode: "new",
    service: { accounts: [], connectorKey: entry.connectorKey, definition: entry.definition, icon: null, name: entry.displayName, tier: entry.publicTier },
    storageReady: true,
  }));
  return { rowHtml, setupHtml };
}

test("a definition sharing a catalogue name is marked on its row and Connect form", () => {
  const { rowHtml, setupHtml } = renderDefinition("added_on_server", "available");
  assert.match(rowHtml, /data-testid="add-source-row-practice-archive"/);
  for (const html of [rowHtml, setupHtml]) {
    assert.ok(html.includes(reviewLine), html);
    assert.match(html, /aria-label="Remove from this list: Practice Archive"/);
    assert.doesNotMatch(html, />Included</);
  }
});

test("an unknown definition is marked without a remove control for an invited person", () => {
  const { rowHtml, setupHtml } = renderDefinition(undefined, undefined);
  for (const html of [rowHtml, setupHtml]) {
    assert.ok(html.includes(unknownLine), html);
    assert.ok(!html.includes(reviewLine), html);
    assert.doesNotMatch(html, /Remove from this list|>Included</);
  }
});

test("an upgraded definition with unknown origin is never offered Remove, even with old admin metadata", () => {
  for (const removal of ["available", "in_use"] as const) {
    const { rowHtml, setupHtml } = renderDefinition("unknown", removal);
    for (const html of [rowHtml, setupHtml]) {
      assert.ok(html.includes(unknownLine), html);
      assert.doesNotMatch(html, /Remove from this list|A data source uses this/);
    }
  }
});

test("an in-use definition keeps the reason beside its disabled remove control", () => {
  const { rowHtml, setupHtml } = renderDefinition("added_on_server", "in_use");
  for (const html of [rowHtml, setupHtml]) {
    const dom = new JSDOM(html);
    const button = dom.window.document.querySelector<HTMLButtonElement>('button[aria-label="Remove from this list: Practice Archive"]');
    assert.equal(button?.disabled, true);
    const reason = dom.window.document.getElementById(button?.getAttribute("aria-describedby") ?? "");
    assert.equal(reason?.textContent, "A data source uses this. Remove that data source first.");
    dom.window.close();
  }
});

test("a shipped definition has neither the unchecked line nor the remove control", () => {
  const { rowHtml, setupHtml } = renderDefinition("shipped", "available");
  for (const html of [rowHtml, setupHtml]) {
    assert.equal(html.includes(reviewLine), false);
    assert.doesNotMatch(html, /Remove from this list/);
  }
});

test("unknown, missing or malformed revision metadata never offers removal", () => {
  for (const metadata of [null, "", "older-format"]) {
    const { rowHtml, setupHtml } = renderDefinition("added_on_server", "available", metadata);
    for (const html of [rowHtml, setupHtml]) {
      assert.ok(html.includes(adminAddedLine), html);
      assert.doesNotMatch(html, /Remove from this list/);
    }
  }
});

const model = buildAddSourceList({
  catalog: [amazon, chase],
  catalogTransientlyUnavailable: false,
  existingAccountsUnavailable: false,
  existingConnectionIds: { chase: ["first", "second"] },
  lifecycleFor: (entry) => installed(entry.connectorKey),
});

test("Add labels only the same-way variants a person can see", async (t) => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example/data-sources/add" });
  const globals = { self: dom.window, window: dom.window, document: dom.window.document, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.body;
  const root = createRoot(container);
  t.after(async () => {
    await React.act(async () => root.unmount());
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  });
  const catalogNames = [
    { first: "Acme", second: "Acme", firstExtra: "acme-alpha", secondExtra: "acme-beta" },
    { first: "Acme", second: "Acme", firstExtra: "acme-alpha", secondExtra: "acme (browser sign-in)", secondKey: "acme (browser sign-in)" },
  ];
  for (const query of ["", "Acme", "Public Acme"]) {
    for (const developerMode of [false, true]) {
      for (const blocked of [false, true]) {
        for (const names of catalogNames) {
          const secondKey = names.secondKey ?? "acme-beta";
          const variant = { ...chase, connectorKey: secondKey, displayName: names.second, publicTier: "development" as const };
          const picker = buildAddSourceList({
            catalog: [
              { ...chase, connectorKey: "acme-alpha", displayName: names.first, serviceName: "Public Acme" },
              blocked ? { ...variant, readiness: { action: "configure", browserBound: true, connectorKey: variant.connectorKey, detail: null, reason: "host_requirement_unmet" } } : variant,
            ],
            catalogTransientlyUnavailable: false,
            existingAccountsUnavailable: false,
            existingConnectionIds: { "acme-alpha": ["acme-saved"] },
            lifecycleFor: (entry) => installed(entry.connectorKey),
          });
          const secondShown = developerMode && query !== "Public Acme" && (!blocked || Boolean(query));
          const label = JSON.stringify({ query, developerMode, blocked, names });
          const row = (key: string) => container.querySelector(`[data-testid="add-source-row-${key}"]`);
          const copy = (extra: string | undefined) => `Acme, from your signed-in browser${extra ? `, ${extra}` : ""}`;
          dom.window.history.replaceState(null, "", `?source_q=${query}`);
          // biome-ignore lint/performance/noAwaitInLoops: Each case uses the same mounted picker.
          await React.act(async () => {
            root.render(withEarly(React.createElement(AppRouterContext.Provider, { value: { refresh: () => undefined } as never },
              React.createElement(AddSourceList, { key: label, model: picker, query })), developerMode));
          });
          const first = row("acme-alpha");
          assert.equal(first?.getAttribute("aria-label"), copy(secondShown ? names.firstExtra : undefined), label);
          assert.equal(Boolean(row(secondKey)), secondShown, label);
          if (secondShown) {
            const second = row(secondKey);
            assert.equal((blocked ? second : second?.querySelector("a"))?.getAttribute("aria-label"), copy(names.secondExtra), label);
            for (const [element, extra] of [[first, names.firstExtra], [second, names.secondExtra]] as const) {
              assert.ok([...element?.querySelectorAll("span") ?? []].some((span) => span.textContent === extra), label);
            }
          } else {
            assert.ok(![...first?.querySelectorAll("span") ?? []].some((span) => span.textContent === names.firstExtra && names.firstExtra !== "Acme"), label);
          }
        }
      }
    }
  }
});

test("a matching active search still offers Clear search", () => {
  const html = renderWithEarly(React.createElement(AddSourceList, { model, query: "Amazon" }));
  assert.match(html, /add-source-list/);
  assert.match(html, />Clear search</);
});

test("a search with no matches hides connected services and shows the empty message", () => {
  const html = renderToStaticMarkup(React.createElement(AddSourceList, { model, query: "quuxzibble" }));
  assert.match(html, /No data sources match/);
  assert.doesNotMatch(html, /data-testid="add-source-row-/);
});

test("a search for a hidden source says where to turn it on instead of saying nothing matches", () => {
  const hidden = { ...model, rows: model.rows.map((row) => ({ ...row, accountCount: 0, hasKnownAccounts: false, publicTier: "development" as const })) };
  const html = renderToStaticMarkup(React.createElement(AddSourceList, { model: hidden, query: "amazon" }));
  assert.match(html, /Matches for ‘amazon’ are hidden\. To see them, turn on “Data sources still in development” in/);
  assert.match(html, /href="\/settings#early-feature-development-sources"[^>]*>Early features<\/a>\./);
  assert.doesNotMatch(html, /No data sources match/);
});

test("service rows show method and existing account count with an explicit add action", () => {
  const html = renderToStaticMarkup(React.createElement(AddSourceList, { model, query: "" }));
  assert.match(html, />Sign in</);
   assert.match(html, /href="\/data-sources\?source_connector=chase"[^>]*>2 accounts connected<\/a>/);
  assert.match(html, /href="\/data-sources\/add\/chase"[^>]*>Add another account</);
  assert.doesNotMatch(html, />Clear search</);

test("a complete single account links directly; an incomplete account read shows no count", () => {
  const input = { catalog: [chase], catalogTransientlyUnavailable: false, existingConnectionIds: { chase: ["saved account"] }, lifecycleFor: (entry: typeof chase) => installed(entry.connectorKey) };
  const render = (existingAccountsUnavailable: boolean) => renderToStaticMarkup(React.createElement(AddSourceList, { model: buildAddSourceList({ ...input, existingAccountsUnavailable }), query: "" }));
  assert.match(render(false), /href="\/data-sources\/chase\?connection_id=saved%20account"[^>]*>1 account connected<\/a>/);
  assert.doesNotMatch(render(true), /\d+ accounts? connected/);
});
});

test("a catalog of blocked services shows their reasons and available actions", () => {
  const blockedOnly = buildAddSourceList({
    catalog: [
      {
        ...chase,
        readiness: {
          action: "configure",
          browserBound: true,
          connectorKey: chase.connectorKey,
          detail: null,
          reason: "host_requirement_unmet",
        },
      },
      {
        ...amazon,
        deploymentReadiness: { blockers: [], guidance: null, state: "needs_config" },
        disposition: "provider_auth_deployment_blocked",
        setupModality: "provider_authorization",
      },
    ],
    catalogTransientlyUnavailable: false,
    existingAccountsUnavailable: false,
    existingConnectionIds: {},
    lifecycleFor: (entry) => installed(entry.connectorKey),
  });
  const render = (query: string) => renderWithEarly(
    React.createElement(
      AppRouterContext.Provider,
      { value: { refresh: () => undefined } as never },
      React.createElement(AddSourceList, { model: blockedOnly, query })
    )
  );
  const html = render("");
  assert.equal(html.includes("No services are available"), false);
  assert.equal(html.includes("Choose another data source"), false);
  assert.ok(html.includes("Unavailable here"));
  assert.ok(html.includes("open the browser Chase needs"));
  assert.ok(html.includes("Sign-in for Amazon needs to be set up on this server"));
  assert.match(html, SIGN_IN_SETTINGS_LINK);
  assert.match(html, BACK_TO_SOURCES_LINK);

  const search = render("Amazon");
  assert.ok(search.includes("Sign-in for Amazon needs to be set up on this server"));
  assert.match(search, SIGN_IN_SETTINGS_LINK);
  assert.doesNotMatch(search, /data-testid="add-source-empty"|open the browser Chase needs/);
});

test("browsing hides a blocked-only service until it is searched for", () => {
  const mixed = buildAddSourceList({
    catalog: [
      {
        ...amazon,
        deploymentReadiness: { blockers: [], guidance: null, state: "needs_config" },
        disposition: "provider_auth_deployment_blocked",
        setupModality: "provider_authorization",
      },
      chase,
    ],
    catalogTransientlyUnavailable: false,
    existingAccountsUnavailable: false,
    existingConnectionIds: { chase: ["first"] },
    lifecycleFor: (entry) => installed(entry.connectorKey),
  });
  const render = (query: string) => renderWithEarly(
    React.createElement(
      AppRouterContext.Provider,
      { value: { refresh: () => undefined } as never },
      React.createElement(AddSourceList, { model: mixed, query }),
    ),
  );
  const browse = render("");
  assert.match(browse, /data-testid="add-source-row-chase"/);
  assert.doesNotMatch(browse, /data-testid="add-source-row-amazon"/);
  const search = render("Amazon");
  assert.match(search, /data-testid="add-source-row-amazon"/);
  assert.match(search, /Sign-in for Amazon needs to be set up on this server/);
  assert.match(search, SIGN_IN_SETTINGS_LINK);
});

test("Add offers setup on the person's own computer with every switch off, and hides one in development", () => {
  const model = buildAddSourceList({
    catalog: [chase, claudeCode, { ...claudeCode, connectorKey: "early-computer", displayName: "Early Computer", publicTier: "development" }],
    catalogTransientlyUnavailable: false,
    existingAccountsUnavailable: false,
    existingConnectionIds: {},
    lifecycleFor: (entry) => installed(entry.connectorKey),
  });
  const list = React.createElement(AddSourceList, { model, query: "" });
  const off = renderToStaticMarkup(withEarly(list, false));
  assert.match(off, /data-testid="add-source-row-chase"/);
  assert.match(off, /data-testid="add-source-row-claude-code"/);
  assert.doesNotMatch(off, /data-testid="add-source-row-early-computer"/);
  assert.match(renderToStaticMarkup(withEarly(list, true)), /data-testid="add-source-row-early-computer"/);
});

test("Add keeps a known device account reachable while the accounts read is incomplete", () => {
  const model = buildAddSourceList({
    catalog: [{ ...claudeCode, publicTier: "development" }],
    catalogTransientlyUnavailable: false,
    existingAccountsUnavailable: true,
    existingConnectionIds: { "claude-code": ["saved"] },
    lifecycleFor: () => installed("claude-code"),
  });
  const list = React.createElement(AddSourceList, { model, query: "" });
  const off = renderToStaticMarkup(withEarly(list, false));
  const on = renderToStaticMarkup(withEarly(list, true));
  const accountHref = /href="\/data-sources\/claude-code\?connection_id=saved"/g;
  assert.equal([...off.matchAll(accountHref)].length, 1);
  assert.doesNotMatch(off, /Add another account|\d+ accounts? connected/);
  assert.match(on, /href="\/data-sources\/claude-code\?connection_id=saved"[^>]*>View account<\/a>/);
  assert.match(on, /href="\/data-sources\/add\/claude-code"[^>]*>Add another account/);
  assert.doesNotMatch(on, /\d+ accounts? connected/);
});

test("Add shows the default development note when the manifest supplies only a refresh rationale", () => {
  const rationale = "Background refresh depends on the owner authentication policy.";
  const manifest = {
    capabilities: {
      public_listing: { tier: "development" as const },
      refresh_policy: { rationale },
    },
    connector_id: practiceSource,
    display_name: practiceName,
  };
  const catalog = buildOwnerConnectorCatalog([manifest], [{
    connector_id: practiceSource,
    connector_modality: "api_network",
    display_name: practiceName,
    public_listing: { tier: "development" },
    registration_status: "registered",
    setup_plan: {
      catalog_disposition: "provider_auth_proof_gated",
      deployment_readiness: { blockers: [], guidance: null, state: "ready" },
      next_step_kind: "open_provider_auth",
      owner_actionable: false,
      setup_modality: "provider_authorization",
      support_state: "experimental",
    },
  }]);
  const model = buildAddSourceList({
    catalog,
    catalogTransientlyUnavailable: false,
    existingAccountsUnavailable: false,
    existingConnectionIds: {},
    lifecycleFor: () => installed(practiceSource),
  });
  const html = renderWithEarly(React.createElement(AddSourceList, { model, query: practiceName }));
  assert.ok(html.includes("This version of DataConnect can’t add this source."));
  assert.ok(!html.includes(rationale));
});

test("a server with only computer services still draws the list, with no heading over nothing", () => {
  const onlyComputerSetup = buildAddSourceList({
    catalog: [claudeCode],
    catalogTransientlyUnavailable: false,
    existingAccountsUnavailable: false,
    existingConnectionIds: {},
    lifecycleFor: (entry) => installed(entry.connectorKey),
  });
  const html = renderWithEarly(React.createElement(AddSourceList, { model: onlyComputerSetup, query: "" }));
  assert.match(html, /data-testid="add-source-list"/);
  assert.match(html, /Claude Code/);
  assert.match(html, /run a short command on the computer that has the data/);
  assert.equal(html.includes("On another computer"), false);
});

test("one data source shows each way as its own row, with no second choice to make", () => {
  const service = {
    ...chase,
    serviceId: "https://registry.pdpp.dev/sources/claude",
    serviceName: "Claude",
  };
  const choices = buildAddSourceList({
    catalog: [
      { ...service, connectorKey: "anthropic-export", displayName: "Claude (export)", browserExport: true, publicTier: "preview" },
      { ...service, connectorKey: "anthropic-live", displayName: "Claude (live)", publicTier: "supported" },
    ],
    catalogTransientlyUnavailable: false,
    existingAccountsUnavailable: false,
    existingConnectionIds: { "anthropic-live": ["live-account"], "anthropic-export": ["export-account"] },
    lifecycleFor: (entry) => installed(entry.connectorKey),
  });
  const html = renderWithEarly(React.createElement(AddSourceList, { model: choices, query: "" }));
  assert.doesNotMatch(html, /[12] connected/u);
  assert.doesNotMatch(html, /<details|<summary/u);
  assert.doesNotMatch(html, /How do you want to copy|Recommended/u);
  // Each way is one row under the one name, and each row is one press to the way's own page.
  assert.equal((html.match(/>Claude</gu) ?? []).length, 2);
  for (const key of ["anthropic-live", "anthropic-export"]) {
    assert.match(html, new RegExp(`data-testid="add-source-row-${key}"`, "u"));
    assert.match(html, new RegExp(`href="/data-sources/add/${key}"`, "u"));
  }
  assert.match(html, /From your signed-in browser/u);
  assert.match(html, /Request a full export/u);
});

test("grouped search finds the displayed service name and connection way title", () => {
  const [first] = model.rows;
  assert.ok(first);
  const service = {
    serviceId: "urn:test:source:archive",
    serviceName: "Example Archive",
    publicTier: "supported" as const,
    block: null,
    accountCount: 0,
  };
  const choices = {
    ...model,
    blocked: [],
    rows: [
      { ...first, ...service, connectorKey: "archive-browser", displayName: "Browser connector", method: "Sign in", way: { title: "Signed-in session", summary: "Copy from the browser" }, action: { href: "/data-sources/add/archive-browser", label: "Open" } },
      { ...first, ...service, connectorKey: "archive-package", displayName: "Archive package", method: "Sign in", way: { title: "Request a full export", summary: "Copy the prepared export" }, action: { href: "/data-sources/add/archive-package", label: "Open" } },
    ],
  };
  const render = (query: string) => renderToStaticMarkup(React.createElement(AddSourceList, { model: choices, query }));
  const serviceSearch = render("Example Archive");
  assert.doesNotMatch(serviceSearch, /<details|<summary/u);
  assert.match(serviceSearch, />Example Archive</u);
  assert.match(serviceSearch, /href="\/data-sources\/add\/archive-browser"/u);
  assert.match(serviceSearch, /href="\/data-sources\/add\/archive-package"/u);
  const waySearch = render("full export");
  assert.match(waySearch, />Request a full export</u);
  assert.match(waySearch, /href="\/data-sources\/add\/archive-package"/u);
  assert.doesNotMatch(waySearch, /href="\/data-sources\/add\/archive-browser"|No data sources match/u);
});

test("a service with two unavailable ways stays grouped under Unavailable here", () => {
  const [first] = model.rows;
  assert.ok(first);
  const way = {
    ...first,
    serviceId: "urn:test:source:archive",
    serviceName: "Example Archive",
    action: null,
    accountCount: 0,
  };
  const unavailable = {
    ...model,
    rows: [],
    blocked: [
      { ...way, connectorKey: "archive-browser", way: { title: "Browser", summary: "" }, block: { checkAgain: false, links: [], message: "Browser not available" } },
      { ...way, connectorKey: "archive-export", way: { title: "Export", summary: "" }, block: { checkAgain: false, links: [], message: "Export not available" } },
    ],
  };
  const html = renderWithEarly(React.createElement(AddSourceList, { model: unavailable, query: "" }));
  assert.equal((html.match(/>Example Archive</gu) ?? []).length, 2);
  assert.match(html, /Unavailable here/);
  assert.match(html, /Browser not available/);
  assert.match(html, /Export not available/);
  assert.doesNotMatch(html, /How do you want to copy/);
});

test("one result states once whether it can be added: its method or its reason, never both", () => {
  const [first] = model.rows;
  assert.ok(first);
  const computer = { ...first, group: "computer" as const, method: "Set up on your computer", accountCount: 0, way: undefined };
  const addable = { ...computer, connectorKey: "claude-code", displayName: "Claude Code", block: null, action: { href: "/data-sources/add/claude-code", label: "Set up on your computer" } };
  const stuck = { ...computer, connectorKey: "local-tool", displayName: "Local tool", action: null, block: { checkAgain: false, links: [], message: "Local tool is still in testing here." } };
  const rowsOf = (html: string) => html.split(/<li\b/u).slice(1).filter((chunk) => chunk.includes('data-testid="add-source-row-'));
  const stuckOnly = renderWithEarly(React.createElement(AddSourceList, { model: { ...model, rows: [], blocked: [stuck] }, query: "" }));
  const [stuckRow] = rowsOf(stuckOnly);
  assert.ok(stuckRow?.includes("Local tool is still in testing here."));
  assert.equal(stuckRow?.includes("Set up on your computer"), false);
  const withAddable = renderWithEarly(React.createElement(AddSourceList, { model: { ...model, rows: [addable], blocked: [] }, query: "" }));
  const [addableRow] = rowsOf(withAddable);
  assert.ok(addableRow?.includes("Set up on your computer"));
  assert.equal(withAddable.includes("Unavailable here"), false);
});

test("the search box and the empty list call things data sources", () => {
  const html = renderToStaticMarkup(React.createElement(AddSourceList, { model, query: "" }));
  assert.match(html, /placeholder="Search for a data source"/);
  assert.doesNotMatch(html, /Search for a service/);
  const empty = renderToStaticMarkup(React.createElement(AddSourceList, { model: { ...model, rows: [], blocked: [] }, query: "" }));
  assert.match(empty, /No data sources can be added yet\./);
  assert.match(empty, /href="\/settings\/data-source-updates"[^>]*>Open Data source updates</);
  assert.doesNotMatch(empty, /service/i);
});

test("missing sign-in storage tells the person who runs the server how, and everyone else whom to ask", () => {
  const withStorage = (youRunThisServer: boolean) => buildAddSourceList({
    catalog: [{ ...ynab, requiresCredentialStorage: true }],
    catalogTransientlyUnavailable: false,
    existingAccountsUnavailable: false,
    existingConnectionIds: {},
    keyStorage: { settings: [], state: "needs_config", youRunThisServer },
    lifecycleFor: (entry) => installed(entry.connectorKey),
  });
  const render = (admin: boolean) => renderToStaticMarkup(React.createElement(
    AppRouterContext.Provider,
    { value: { refresh: () => undefined } as never },
    React.createElement(AddSourceList, { model: withStorage(admin), query: "YNAB" }),
  ));
  const member = render(false);
  assert.match(member, /store sign-in details yet\. Ask an admin\./);
  assert.doesNotMatch(member, /Open setup guide/);
  const admin = render(true);
  assert.match(admin, /Open setup guide/);
  assert.doesNotMatch(admin, /Ask an admin/);
});

test("flat same-name rows expose different way descriptions and accessible link names", () => {
  const collision = buildAddSourceList({
    catalog: [
      { ...ynab, connectorKey: "fixture-token", displayName: "Example" },
      { ...chase, connectorKey: "fixture-browser", displayName: "Example" },
    ],
    catalogTransientlyUnavailable: false,
    existingAccountsUnavailable: false,
    existingConnectionIds: {},
    lifecycleFor: entry => installed(entry.connectorKey),
  });
  assert.deepEqual(collision.rows.map(row => row.connectorKey), ["fixture-browser", "fixture-token"]);
  const html = renderToStaticMarkup(React.createElement(AddSourceList, { model: collision, query: "example" }));
  assert.match(html, /aria-label="Example, from your signed-in browser"/);
  assert.match(html, /aria-label="Example, with a key"/);
  assert.match(html, />From your signed-in browser</);
  assert.match(html, />With a key</);
  assert.doesNotMatch(html, />Example \(Browser Sign-In\)</);
});

test("the existing-account action uses the wrapping trailing link on a phone", (t) => {
  const html = renderToStaticMarkup(React.createElement(AddSourceList, { model, query: "" }));
  const dom = new JSDOM(html);
  t.after(() => dom.window.close());
  const action = dom.window.document.querySelector('[data-testid="add-source-row-chase"] .rr-g-add-way > .rr-g-row__trail > a');
  assert.equal(action?.textContent, "Add another account");
  const css = readFileSync(new URL("../../../../styles/grammar.css", import.meta.url), "utf8");
  assert.match(css, /@media \(max-width: 600px\) \{\s*\.rr-g-record-name \{[^}]*\}\s*\.rr-g-row\.rr-g-add-way\[data-mark\] \{[^}]*fit-content\(45%\)/);
  assert.match(css, /\.rr-g-add-way > \.rr-g-row__trail > a \{[^}]*white-space:\s*normal/);
});

async function mountFinder(t: import("node:test").TestContext, url: string) {
  const dom = new JSDOM('<div id="root"></div>', { url });
  const globals = { self: dom.window, window: dom.window, document: dom.window.document, Event: dom.window.Event, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  t.after(async () => {
    await React.act(async () => root.unmount());
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  });
  const render = (listModel: typeof model, query: string) => React.act(async () => {
    root.render(withEarly(React.createElement(AppRouterContext.Provider, { value: { refresh: () => undefined } as never },
      React.createElement(AddSourceList, { model: listModel, query })), true));
  });
  const clearButton = () => [...dom.window.document.querySelectorAll("button")].find((button) => button.textContent === "Clear search");
  return { dom, render, clearButton };
}

test("Clear search empties the field and returns keyboard focus to it", async (t) => {
  const { dom, render, clearButton } = await mountFinder(t, "https://console.example/data-sources/add?source_q=Amazon");
  await render(model, "Amazon");
  const field = dom.window.document.getElementById("source_q") as HTMLInputElement;
  assert.equal(field.value, "Amazon");
  const clear = clearButton();
  assert.ok(clear);
  clear.focus();
  assert.ok(dom.window.document.activeElement === clear);
  // Changed branch: refocusAfterClear, then `(input.current ?? view.current)?.focus()` after the update.
  await React.act(async () => clear.click());
  assert.ok(clearButton() === undefined, "the button leaves with the query");
  assert.equal(field.value, "");
  // Compare identities, not elements: a failed equal would print the whole document.
  assert.ok(dom.window.document.activeElement === field, `focus is back on the search field, not ${dom.window.document.activeElement?.tagName}`);
  assert.equal(new URL(dom.window.location.href).searchParams.get("source_q"), null, "the query state is cleared as before");
  assert.ok(dom.window.document.querySelector('[data-testid="add-source-row-chase"]'), "the full list is back");
});

test("when clearing leaves no search field, focus lands on the finder view", async (t) => {
  const { dom, render, clearButton } = await mountFinder(t, "https://console.example/data-sources/add?source_q=acme");
  const emptyCatalog = { ...model, rows: [], blocked: [] };
  await render(emptyCatalog, "acme");
  assert.match(dom.window.document.body.textContent ?? "", /No data sources match/);
  const clear = clearButton();
  assert.ok(clear);
  clear.focus();
  await React.act(async () => clear.click());
  // The field hides when there is nothing to search; the view itself takes focus, not the body.
  assert.ok(dom.window.document.getElementById("source_q") === null);
  const focused = dom.window.document.activeElement as HTMLElement | null;
  assert.ok(focused && focused !== dom.window.document.body, "focus is not lost to the page body");
  assert.equal(focused.getAttribute("tabindex"), "-1");
  assert.ok(focused.textContent?.includes("No data sources can be added yet."), "the focused view holds the empty-list message");
});

test("a new catalog model with the same query gives fresh results", async (t) => {
  const { dom, render } = await mountFinder(t, "https://console.example/data-sources/add?source_q=a");
  await render(model, "a");
  const listed = () => [...dom.window.document.querySelectorAll('[data-testid^="add-source-row-"]')].map((row) => row.getAttribute("data-testid"));
  assert.ok(listed().includes("add-source-row-chase"));
  const updated = buildAddSourceList({
    catalog: [amazon, ynab],
    catalogTransientlyUnavailable: false,
    existingAccountsUnavailable: false,
    existingConnectionIds: {},
    lifecycleFor: (entry) => installed(entry.connectorKey),
  });
  // Changed expression: useMemo(..., [model, searchText, developerMode]).
  await render(updated, "a");
  assert.ok(!listed().includes("add-source-row-chase"), "rows from the old catalog are gone");
  assert.ok(listed().includes("add-source-row-ynab"), "rows from the new catalog are shown");
});
