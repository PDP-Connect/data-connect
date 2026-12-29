// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test, { mock } from "node:test";
import { buildOwnerConnectorCatalog, type CatalogManifestLike, type ConnectorCatalogEntry } from "../../lib/connection-catalog.ts";
import { parseConnectorInstallCatalogResponse, type ConnectorInstallCatalogEntry } from "../../lib/connector-install-contract.ts";
import type { ConnectorInstallLifecycle } from "../../lib/connector-install-presentation.ts";
import { buildConnectorInstallLifecycleByConnector, connectorLookupKey } from "../../lib/connector-install-presentation.ts";
import { sourceSetupCardModel } from "../../lib/source-setup-presentation.ts";
import { buildAddSourceList, isConnectableEntry, noMatchCopy, searchAddSourceList, setupGroup } from "./add-source-list-model.ts";
import { ALL_ENTRIES, amazon, appleHealth, chase, claudeCode, installed, notInstalled, whoop, ynab } from "./add-flow-fixtures.ts";

const lifecycles: Record<string, ConnectorInstallLifecycle> = {
  amazon: notInstalled("amazon"),
  "apple-health": notInstalled("apple-health"),
  chase: installed("chase"),
  "claude-code": notInstalled("claude-code"),
  whoop: notInstalled("whoop"),
  ynab: notInstalled("ynab"),
};

function build(existing: Record<string, readonly string[]> = {}, catalog: readonly ConnectorCatalogEntry[] = ALL_ENTRIES) {
  return buildAddSourceList({
    catalog,
    existingAccountsUnavailable: false, catalogTransientlyUnavailable: false,
    existingConnectionIds: existing,
    lifecycleFor: (entry) => lifecycles[connectorLookupKey(entry.connectorKey)] ?? { catalog: null, installed: null },
  });
}

// Design "Page 1" / "Rows with no way to connect: Not listed".
test("the list shows only services that can be connected, in one A to Z list whatever way each connects", () => {
  const model = build();
  assert.deepEqual(
    model.rows.map((row) => `${row.group}:${row.displayName}`),
    ["sign-in:Amazon", "file:Apple Health", "sign-in:Chase", "computer:Claude Code", "key:YNAB"]
  );
  assert.equal(model.rows.some((row) => row.connectorKey === whoop.connectorKey), false);
  assert.deepEqual(model.blocked.map((row) => row.displayName), ["WHOOP"]);
});

// A member is not offered sources set up on the computer that runs DataConnect (page.tsx drops them before the
// list is built), so a search for one gives the ordinary no-match line.
test("a catalog without the computer sources lists none and finds none by name", () => {
  const model = build({}, ALL_ENTRIES.filter((entry) => setupGroup(entry) !== "computer"));
  assert.equal(model.rows.some((row) => row.group === "computer"), false);
  const result = searchAddSourceList(model, "Claude Code");
  assert.equal(result.kind, "no-match");
});

test("a source set up on the person's own computer is offered with every switch off", () => {
  // claudeCode is a real catalogue entry: a local collector set up on the person's own computer.
  assert.equal(setupGroup(claudeCode), "computer");
  for (const publicTier of ["supported", "preview"] as const) {
    const result = searchAddSourceList(build({}, [{ ...claudeCode, publicTier }]), "");
    assert.equal(result.kind, "rows");
    if (result.kind === "rows") {
      assert.deepEqual(result.rows.map((row) => row.action), [{ href: "/data-sources/add/claude-code", label: "Set up on your computer" }], publicTier);
    }
  }
});

test("a source in development on the person's own computer needs the development switch; a known account stays reachable", () => {
  const development = { ...claudeCode, publicTier: "development" as const };
  const model = build({}, [development, chase]);
  const browse = searchAddSourceList(model, "");
  assert.equal(browse.kind, "rows");
  if (browse.kind === "rows") assert.deepEqual(browse.rows.map((row) => row.connectorKey), ["chase"]);
  assert.equal(searchAddSourceList(model, "Claude Code").kind, "hidden");
  assert.equal(searchAddSourceList(model, "Claude Code", true).kind, "rows");
  for (const existingAccountsUnavailable of [false, true]) {
    const saved = searchAddSourceList(buildAddSourceList({
      catalog: [development],
      catalogTransientlyUnavailable: false,
      existingAccountsUnavailable,
      existingConnectionIds: { "claude-code": ["cin_cc"] },
      lifecycleFor: () => notInstalled("claude-code"),
    }), "Claude Code");
    assert.equal(saved.kind, "rows");
    if (saved.kind === "rows") {
      assert.equal(saved.rows[0]?.accountCount, existingAccountsUnavailable ? 0 : 1);
      assert.deepEqual(saved.rows[0]?.action, { href: "/data-sources/claude-code?connection_id=cin_cc", label: "View accounts" });
    }
  }
});

test("names that differ only in case or number sort the way a person reads them", () => {
  const names = ["Library 10", "library 2", "Library 1", "Zebra", "apple"];
  const catalog = names.map((displayName, index) => ({ ...chase, connectorKey: `n-${index}`, displayName }));
  const model = buildAddSourceList({
    catalog, catalogTransientlyUnavailable: false, existingAccountsUnavailable: false, existingConnectionIds: {},
    lifecycleFor: (entry) => installed(entry.connectorKey),
  });
  assert.deepEqual(model.rows.map((row) => row.displayName), ["apple", "Library 1", "library 2", "Library 10", "Zebra"]);
});

test("the picker says a key when the way’s declared kind is a key or token, even beside another value", () => {
  const token = { env: ["SAMPLE_TOKEN"], label: "Access token", name: "secret", secret: true, type: "password" };
  const password = { env: ["SAMPLE_PASSWORD"], label: "Password", name: "password", secret: true, type: "password" };
  const username = { env: ["SAMPLE_USERNAME"], label: "Username", name: "username", type: "text" };
  const template = {
    connector_id: "ynab",
    connector_modality: "api_network",
    registration_status: "registered",
    setup_plan: {
      catalog_disposition: "static_secret_connect",
      deployment_readiness: ynab.deploymentReadiness,
      next_step_kind: "capture_static_secret",
      owner_actionable: true,
      setup_modality: "static_secret",
      support_state: "supported",
    },
  };
  const cases = [
    ["personal_access_token", [token], "Enter a key"],
    ["personal_access_token", [username, token], "Enter a key"],
    ["api_key", [username, token], "Enter a key"],
    ["username_password", [username, password], "Enter your sign-in details"],
    ["password", [password], "Enter your sign-in details"],
  ] as const;
  for (const [kind, fields, label] of cases) {
    const catalog = buildOwnerConnectorCatalog([{
      connector_id: template.connector_id,
      setup: { modality: "static_secret", credential_capture: { kind, fields } },
    }], [template]);
    const [row] = build({}, catalog).rows;
    assert.equal(row?.method, label);
    assert.equal(row?.action?.label, label);
  }
});

test("a package that is not installed yet is named from its declared credential kind", () => {
  // The fresh-install catalog carries the declaration with the package, so Steam
  // reads "Enter a key" there as it does once registered, and a sign-in-details
  // service keeps its own words.
  for (const [kind, label] of [["api_key", "Enter a key"], ["personal_access_token", "Enter a key"], ["username_password", "Enter your sign-in details"]] as const) {
    const packages = [freshPackage("key-service", {
      bindings: { network: { required: true } },
      credential_kind: kind,
      setup_modality: "static_secret",
    })];
    const catalog = buildOwnerConnectorCatalog([], [], packages);
    const lifecycle = buildConnectorInstallLifecycleByConnector(packages, []);
    const model = buildAddSourceList({
      catalog,
      existingAccountsUnavailable: false,
      catalogTransientlyUnavailable: false,
      existingConnectionIds: {},
      lifecycleFor: (entry) => lifecycle[entry.connectorKey] ?? null,
    });
    assert.equal(model.rows[0]?.method, label, kind);
  }
});

// Design 6A: an existing service keeps an account action beside its setup verdict.
test("an added service that cannot take a second account is still a row, and opens its own page", () => {
  const model = build({ amazon: ["cin_a"], whoop: ["cin_w"] });
  const whoopRow = model.rows.find((row) => row.connectorKey === "whoop");
  assert.ok(whoopRow, "WHOOP has an account, so it is listed");
  assert.equal(whoopRow.accountCount, 1);
  assert.deepEqual(whoopRow.action, { href: "/data-sources/whoop?connection_id=cin_w", label: "View accounts" });
  assert.equal(model.blocked.some((row) => row.displayName === "WHOOP"), false);
  assert.deepEqual(searchAddSourceList(model, "whoo").kind, "rows");
});

test("an added service that can take a second account opens the connect page", () => {
  const amazonRow = build({ amazon: ["cin_a"] }).rows.find((row) => row.connectorKey === "amazon");
  assert.ok(amazonRow);
  assert.equal(amazonRow.accountCount, 1);
  assert.deepEqual(amazonRow.action, { href: "/data-sources/add/amazon", label: "Add another account" });
});

// DEC-061: a saved service that left the catalog still gets its own named row.
test("a saved service that is no longer in the catalog is listed by its saved name", () => {
  const model = buildAddSourceList({
    catalog: ALL_ENTRIES,
    existingAccountsUnavailable: false,
    catalogTransientlyUnavailable: false,
    existingConnectionIds: { "retired-service": ["cin_old"], amazon: ["cin_a"] },
    uncataloguedNames: { "retired-service": "Retired Service Archive" },
    lifecycleFor: (entry) => lifecycles[connectorLookupKey(entry.connectorKey)] ?? { catalog: null, installed: null },
  });
  const retired = model.rows.find((row) => row.connectorKey === "retired-service");
  assert.ok(retired, "the saved service has its own row");
  assert.equal(retired.displayName, "Retired Service Archive");
  assert.equal(retired.accountCount, 1);
  assert.deepEqual(retired.action, { href: "/data-sources/retired-service?connection_id=cin_old", label: "View accounts" });
  assert.equal(model.blocked.some((row) => row.connectorKey === "retired-service"), false);
  assert.equal(model.accountsNotInCatalog, true);
  assert.equal(model.rows.find((row) => row.connectorKey === "amazon")?.accountCount, 1);
  assert.deepEqual(searchAddSourceList(model, "archive").kind, "rows");
});

// Design 6A: existing service rows show the account count.
test("the list counts accounts for each service", () => {
  const model = build({ amazon: ["cin_a"], chase: [] });
  const counts = Object.fromEntries(model.rows.map((row) => [row.connectorKey, row.accountCount]));
  assert.equal(counts.amazon, 1);
  assert.equal(counts.chase, 0);
  assert.equal(counts.ynab, 0);
});

// Design "Honest states": a host that cannot run the package is not offered.
test("a service whose package the host cannot run is not listed", () => {
  const blocked: ConnectorInstallLifecycle = {
    catalog: { ...notInstalled("amazon").catalog, bindings: { network: { available: false, reason: "offline" } } } as never,
    installed: null,
  };
  assert.equal(isConnectableEntry(amazon, blocked, false), false);
  assert.equal(isConnectableEntry(amazon, notInstalled("amazon"), false), true);
});

// Design "Rows with no way to connect": a service with no package and not registered is not listed.
test("a service with no package and no registration is not listed", () => {
  assert.equal(isConnectableEntry({ ...chase, registrationStatus: undefined }, { catalog: null, installed: null }, false), false);
});

test("a fresh Add page offers published sign-in, key, file and collector setup, A to Z by name", () => {
  const packages: ConnectorInstallCatalogEntry[] = [
    freshPackage("terminal", { bindings: { filesystem: { required: true } } }),
    freshPackage("archive", { bindings: { filesystem: { required: true } }, setup_modality: "manual_or_upload" }),
    freshPackage("key-service", { bindings: { network: { required: true } }, setup_modality: "static_secret" }),
    freshPackage("sign-in", { tier: "preview" }),
    freshPackage("browser-unavailable", { bindings: { browser: { available: false, required: true } } }),
    freshPackage("development", { tier: "development" }),
    freshPackage("unknown", { tier: undefined }),
    freshPackage("not-latest", { latest: false }),
    freshPackage("unrelated", { bindings: { network: { required: true } } }),
  ];
  const catalog = buildOwnerConnectorCatalog([], [], packages);
  const lifecycle = buildConnectorInstallLifecycleByConnector(packages, []);
  const model = buildAddSourceList({
    catalog,
    existingAccountsUnavailable: false,
    catalogTransientlyUnavailable: false,
    existingConnectionIds: {},
    lifecycleFor: (entry) => lifecycle[entry.connectorKey] ?? null,
  });

  const offered = ["archive", "key-service", "sign-in", "terminal"];
  assert.deepEqual(model.rows.map((row) => row.connectorKey), offered);
  for (const entry of catalog) {
    const state = lifecycle[entry.connectorKey]!;
    const addable = offered.includes(entry.connectorKey);
    assert.equal(isConnectableEntry(entry, state, false), addable, entry.connectorKey);
    const card = sourceSetupCardModel(entry, state, false);
    assert.equal(card.state === "needs_install", addable, entry.connectorKey);
    assert.notEqual(card.state, "ready", entry.connectorKey);
  }
  assert.ok(model.blocked.find((row) => row.connectorKey === "browser-unavailable")?.block?.message.includes("can’t open the browser"));

  const blockedHost = buildAddSourceList({
    catalog,
    existingAccountsUnavailable: false, catalogTransientlyUnavailable: false,
    existingConnectionIds: {},
    keyStorage: { state: "needs_config", settings: [] },
    lifecycleFor: (entry) => {
      const state = lifecycle[entry.connectorKey];
      assert.ok(state);
      return entry.modality === "browser_bound" ? { ...state, browserSetupUnavailable: true } : state;
    },
  });
  assert.deepEqual(blockedHost.rows.map((row) => row.connectorKey), ["archive", "terminal"]);
  assert.ok(blockedHost.blocked.find((row) => row.connectorKey === "sign-in")?.block?.message.includes("can’t open the browser"));
});

function freshPackage(connectorKey: string, overrides: Partial<ConnectorInstallCatalogEntry> = {}): ConnectorInstallCatalogEntry {
  return {
    bindings: { browser: { required: true } },
    connector_id: connectorKey,
    connector_key: connectorKey,
    digest: `sha256:${"1".repeat(64)}`,
    display_name: connectorKey,
    latest: true,
    tier: "supported",
    version: "1.0.0",
    ...overrides,
  };
}

test("the published catalog parser keeps a deprecated release out of Add", () => {
  const catalog = parseConnectorInstallCatalogResponse({
    data: [{ ...freshPackage("retired"), tier: "deprecated" }],
    object: "connector_install_catalog",
  });
  assert.equal(catalog.skipped, 1);
  assert.deepEqual(buildOwnerConnectorCatalog([], [], catalog.data), []);
});

test("a fresh signed file source offers import and waits for the installed setup declaration", () => {
  const archive = {
    connector_id: "archive",
    connector_key: "archive",
    digest: "sha256:13687c6441cede6b6a50169f9d66c28878bdb1212c694c4152896612453f5d68",
    display_name: "Archive",
    latest: true,
    setup_modality: "manual_or_upload",
    tier: "supported",
    version: "1.0.0",
    bindings: { filesystem: { required: true } },
  } satisfies ConnectorInstallCatalogEntry;
  const [entry] = buildOwnerConnectorCatalog([], [], [archive]);
  assert.ok(entry);
  assert.equal(entry.disposition, "manual_upload_pending");
  const [lifecycle] = Object.values(buildConnectorInstallLifecycleByConnector([archive], []));
  assert.ok(lifecycle);
  const model = buildAddSourceList({
    catalog: [entry],
    existingAccountsUnavailable: false,
    catalogTransientlyUnavailable: false,
    existingConnectionIds: {},
    lifecycleFor: () => lifecycle,
  });
  assert.deepEqual(model.rows[0]?.action, { href: "/data-sources/add/archive", label: "Import a file" });
  const card = sourceSetupCardModel(entry, lifecycle, false);
  assert.equal(card.state, "needs_install", "install before opening a form that needs the full declaration");
  assert.equal(isConnectableEntry({ ...entry, registrationStatus: "registered" }, lifecycle, false), false);
  assert.equal(isConnectableEntry(entry, { ...lifecycle, catalog: null }, false), false);
  assert.equal(isConnectableEntry(entry, {
    ...lifecycle,
    catalog: { ...archive, bindings: { filesystem: { available: false } } },
  }, false), false);
});

test("preview permits install-before-proof, but development and unknown tiers do not", () => {
  const unregistered = { ...claudeCode, disposition: "local_collector_unproven", registrationStatus: undefined } as ConnectorCatalogEntry;
  for (const publicTier of ["supported", "preview", "development", "unknown"] as const) {
    const expected = publicTier === "supported" || publicTier === "preview";
    assert.equal(isConnectableEntry({ ...unregistered, publicTier }, notInstalled("claude-code"), false), expected);
    assert.equal(isConnectableEntry({ ...unregistered, publicTier }, notInstalled("claude-code"), true), expected);
    assert.equal(isConnectableEntry({ ...claudeCode, publicTier }, installed("claude-code"), false), true,
      "a registered, proven collector keeps its setup path regardless of tier");
  }
});

test("every row links to its own connect page, with no install step in the link", () => {
  for (const row of build().rows) {
    assert.equal(row.action?.href, `/data-sources/add/${encodeURIComponent(row.connectorKey)}`);
  }
});

// A known service can explain a setup block. An unknown name has no result.
test("standard search distinguishes a blocked service from an unknown service", () => {
  const model = build();
  const blocked = searchAddSourceList(model, "whoo");
  assert.equal(blocked.kind, "rows");
  assert.equal(blocked.blocked[0]?.displayName, "WHOOP");
  assert.ok(blocked.blocked[0]?.block?.message);
  assert.deepEqual(searchAddSourceList(model, "zzz"), { kind: "no-match", query: "zzz" });
  const hit = searchAddSourceList(model, "ama", true);
  assert.equal(hit.kind, "rows");
  assert.deepEqual(searchAddSourceList(model, "  ").kind, "rows");
});

test("search finds the displayed setup method after name matches", () => {
  const model = build();
  for (const query of ["CSV", "FILE", "import"]) {
    const result = searchAddSourceList(model, query);
    assert.equal(result.kind, "rows");
    if (result.kind === "rows") assert.ok(result.rows.some((row) => row.method === "Import a file"));
  }
  const fileRow = model.rows.find((row) => row.method === "Import a file")!;
  const result = searchAddSourceList({ ...model, rows: [fileRow, { ...fileRow, displayName: "File Service", connectorKey: "file-service" }] }, "file");
  assert.equal(result.kind, "rows");
  if (result.kind === "rows") assert.equal(result.rows[0]?.displayName, "File Service");
});

test("unmatched searches explain how to find a file import", () => {
  assert.equal(noMatchCopy("zzz"), "No data sources match ‘zzz’. Importing a file? Search for the data source the file came from.");
});

test("file keywords match prefixes of at least two letters, not arbitrary substrings", () => {
  const model = build();
  const file = model.rows.find((row) => row.group === "file");
  assert.ok(file);
  const isolated = { ...model, rows: [{ ...file, displayName: "Zephyr", way: undefined }], blocked: [] };
  for (const query of ["file", "fil", "import", "imp", "csv"]) {
    assert.equal(searchAddSourceList(isolated, query).kind, "rows", query);
  }
  for (const query of ["a", "i", "ort", "port", "ile", "zzz"]) {
    const result = searchAddSourceList(isolated, query);
    assert.deepEqual(result, { kind: "no-match", query });
    assert.equal(noMatchCopy(query), `No data sources match ‘${query}’. Importing a file? Search for the data source the file came from.`);
  }
  assert.equal(searchAddSourceList(isolated, "eph").kind, "rows", "names still match substrings");
});

test("Developer mode can search for services that cannot be added", () => {
  const result = searchAddSourceList(build(), "whoo", true);
  assert.equal(result.kind, "rows");
  assert.equal(result.blocked[0]?.displayName, "WHOOP");
  assert.ok(result.blocked[0]?.block?.message);
});

test("a saved account for a service that cannot be added remains searchable and links to its data source", () => {
  const result = searchAddSourceList(build({ whoop: ["cin_w"] }), "whoo");
  assert.equal(result.kind, "rows");
  if (result.kind === "rows") {
    assert.equal(result.rows[0]?.action?.href, "/data-sources/whoop?connection_id=cin_w");
  }
});

test("an addable preview match is searchable for a normal owner with every switch off", () => {
  const result = searchAddSourceList(build({}, [{ ...amazon, publicTier: "preview" }]), "ama");
  assert.equal(result.kind, "rows");
  if (result.kind === "rows") {
    assert.equal(result.rows[0]?.connectorKey, amazon.connectorKey);
  }
});

test("fixtures cover each kind of service the design names", () => {
  assert.deepEqual(
    [amazon, ynab, appleHealth, claudeCode].map((entry) => entry.disposition),
    ["browser_collector_manual", "static_secret_connect", "manual_upload_connect", "local_collector_enroll"]
  );
});


test("an unavailable-first alias does not hide a usable service", () => {
  const blocked = { ...appleHealth, connectorKey: "apple_health", disposition: "unknown_unsupported" } as ConnectorCatalogEntry;
  const model = build({}, [blocked, appleHealth]);
  assert.equal(model.rows.length, 1);
  assert.equal(model.rows[0]?.connectorKey, "apple-health");
  assert.deepEqual(model.blocked, []);
});

test("saved account keys normalize across catalog aliases", () => {
  const model = build({ apple_health: ["cin_a"] }, [appleHealth]);
  assert.equal(model.rows[0]?.accountCount, 1);
});

mock.module("server-only", { namedExports: {} });

test("colliding registered connector spellings keep exact names, origins, links and account ownership", async () => {
  const { findCatalogEntry } = await import("./add-source-catalog-read.ts");
  const shipped = { ...ynab, connectorKey: "practice-source", displayName: "Included Example",
    definition: { connectorId: "practice-source", origin: "shipped" as const } };
  const added = { ...ynab, connectorKey: "practice_source", displayName: "Locally Added Example",
    definition: { connectorId: "practice_source", origin: "added_on_server" as const, removal: "available" as const, revision: `sha256:${"b".repeat(64)}` } };
  for (const catalog of [[added, shipped], [shipped, added]]) {
    const read = {
      catalog, existingAccountsUnavailable: false, catalogTransientlyUnavailable: false,
      existingConnectionIds: { "practice-source": ["one"] }, lifecycleFor: (entry: ConnectorCatalogEntry) => installed(entry.connectorKey),
    };
    const picker = buildAddSourceList(read);
    assert.equal(picker.rows.length, 2);
    for (const entry of catalog) {
      const row = picker.rows.find((candidate) => candidate.connectorKey === entry.connectorKey);
      assert.ok(row);
      assert.equal(row.displayName, entry.displayName);
      assert.equal(row.action?.href, `/data-sources/add/${entry.connectorKey}`);
      assert.deepEqual(row.definition, entry.definition);
      assert.equal(row.accountCount, entry === shipped ? 1 : 0);
      assert.equal(findCatalogEntry(read, row.connectorKey), entry);
    }
  }
});

test("list and route lookup choose the connectable alias in either input order", async () => {
  const { findCatalogEntry } = await import("./add-source-catalog-read.ts");
  const usable = { ...ynab, connectorKey: "my-service" };
  const blocked = { ...usable, connectorKey: "my_service", publicTier: "preview", disposition: "unknown_unsupported" } as ConnectorCatalogEntry;
  for (const catalog of [[blocked, usable], [usable, blocked]]) {
    const read = {
      catalog,
      existingAccountsUnavailable: false, catalogTransientlyUnavailable: false,
      existingConnectionIds: {},
      lifecycleFor: () => notInstalled("my-service"),
    };
    const row = buildAddSourceList(read).rows[0]!;
    assert.equal(row.connectorKey, usable.connectorKey);
    assert.equal(findCatalogEntry(read, row.connectorKey), usable);
  }
});

test("standard search explains why an unsaved sign-in service is blocked", () => {
  const blockedChase = { ...chase, readiness: { action: "configure", browserBound: true, connectorKey: "chase", detail: null, reason: "host_requirement_unmet" } } as ConnectorCatalogEntry;
  const model = build({}, [blockedChase, ynab]);
  assert.deepEqual(model.rows.map((row) => row.connectorKey), ["ynab"]);
  for (const experimentalSourcesEnabled of [false, true]) {
    const result = searchAddSourceList(model, "chase", experimentalSourcesEnabled);
    assert.equal(result.kind, "rows");
    assert.equal(result.blocked[0]?.connectorKey, "chase");
    assert.equal(result.blocked[0]?.block?.message, "This server can’t open the browser Chase needs.");
  }
});

// The list and the page must agree: a service the console holds as installed, but whose server verdict
// says that a package is required, is shown in search with an explanation.
test("search marks an installed service with an unconfirmed package and offers a service still to install", () => {
  const verdict = { action: "install", browserBound: true, detail: null, reason: "not_installed" };
  const chaseNoArtifact = { ...chase, readiness: { ...verdict, connectorKey: "chase" } } as ConnectorCatalogEntry;
  const amazonToInstall = { ...amazon, readiness: { ...verdict, connectorKey: "amazon" } } as ConnectorCatalogEntry;
  const model = build({}, [chaseNoArtifact, amazonToInstall]);
  assert.deepEqual(model.rows.map((row) => row.connectorKey), ["amazon"]);
  const result = searchAddSourceList(model, "chase");
  assert.equal(result.kind, "rows");
  assert.equal(result.blocked[0]?.block?.message, "Couldn’t check whether Chase can be added.");
});

const signInBlockedReadiness = { action: "configure", browserBound: true, detail: null, reason: "host_requirement_unmet" } as const;

test("among aliases of one service the one that can really be added wins over a sign-in-blocked one", () => {
  const blockedAlias = { ...ynab, connectorKey: "my_service", readiness: { ...signInBlockedReadiness, connectorKey: "my_service" } } as ConnectorCatalogEntry;
  const okAlias = { ...ynab, connectorKey: "my-service" };
  for (const catalog of [[blockedAlias, okAlias], [okAlias, blockedAlias]]) {
    const row = build({}, catalog).rows[0]!;
    assert.equal(row.connectorKey, "my-service");
    assert.equal(row.block, null);
  }
});

test("an account already added in a sign-in-blocked state links to its own page", () => {
  const blockedChase = { ...chase, readiness: { ...signInBlockedReadiness, connectorKey: "chase" } } as ConnectorCatalogEntry;
  const row = build({ chase: ["conn_1"] }, [blockedChase]).rows[0]!;
  assert.equal(row.action?.href, "/data-sources/chase?connection_id=conn_1");
});


test("unchecked setup stays visible with a retry message", () => {
  const unchecked = { ...amazon, disposition: "setup_unchecked", supportState: "unchecked", nextStepKind: "unchecked", deploymentReadiness: { blockers: [], guidance: null, state: "unchecked", reason: "settings_read_failed" } } as ConnectorCatalogEntry;
  const model = build({}, [unchecked, chase]);
  assert.equal(model.blocked.find((row) => row.connectorKey === "amazon")?.block?.message, "Couldn’t check whether Amazon can be added.");
  assert.ok(model.rows.some((row) => row.connectorKey === "chase"));
  assert.equal(isConnectableEntry(unchecked, null, false), false);
});

test("the picker keeps every matching block and names its setup method", () => {
  const blocked = { ...whoop, displayName: "Test blocked A" };
  const archive = { ...appleHealth, connectorKey: "archive", displayName: "Test blocked B", disposition: "manual_upload_pending" } as const;
  const usable = { ...amazon, displayName: "Test ready" };
  const result = searchAddSourceList(build({}, [blocked, archive, usable]), "test", true);
  assert.equal(result.kind, "rows");
  assert.equal(result.rows[0]?.method, "Sign in");
  assert.deepEqual(result.blocked.map((row) => [row.displayName, row.method]), [
    ["Test blocked A", "Sign in"],
    ["Test blocked B", "Import a file"],
  ]);
});

test("the picker counts existing accounts across aliases and labels the add path", () => {
  const model = build({ "apple-health": ["cin_a"], apple_health: ["cin_a", "cin_b"] }, [appleHealth]);
  assert.equal(model.rows[0]?.accountCount, 2);
  assert.deepEqual(model.rows[0]?.action, { href: "/data-sources/add/apple-health", label: "Add another account" });
});

test("Add offers a preview with every switch off, and a source in development only with its switch on", () => {
  for (const [publicTier, developmentSources] of [["preview", false], ["preview", true], ["development", true]] as const) {
    const shown = searchAddSourceList(build({}, [{ ...chase, publicTier }]), "chase", developmentSources);
    assert.equal(shown.kind, "rows", publicTier);
    if (shown.kind === "rows") {
      assert.equal(shown.rows[0]?.connectorKey, chase.connectorKey);
      assert.equal(shown.rows[0]?.action?.href, "/data-sources/add/chase");
    }
  }
  const development = { ...chase, publicTier: "development" as const };
  assert.equal(searchAddSourceList(build({}, [development]), "chase").kind, "hidden");
  const saved = searchAddSourceList(build({ chase: ["cin_saved"] }, [development]), "chase");
  assert.equal(saved.kind, "rows");
  if (saved.kind === "rows") {
    assert.equal(saved.rows[0]?.action?.label, "View accounts");
    assert.match(saved.rows[0]?.action?.href ?? "", /connection_id=cin_saved/);
  }
});

test("a service's released connector stands for it before a preview one, and a preview before one in development", () => {
  const as = (publicTier: "supported" | "preview" | "development") => ({ ...appleHealth, publicTier, connectorKey: publicTier === "supported" ? "apple_health" : "apple-health" });
  for (const order of [[as("preview"), as("supported")], [as("supported"), as("preview")]]) {
    const model = build({}, order);
    assert.deepEqual(model.rows.map((row) => row.publicTier), ["supported"]);
  }
  const model = build({}, [{ ...as("development"), connectorKey: "apple_health" }, as("preview")]);
  assert.deepEqual(model.rows.map((row) => row.publicTier), ["preview"]);
});

test("development tier is absent from ordinary search and named in Developer mode", () => {
  const model = build({}, [{ ...whoop, publicTier: "development", displayName: "A test service" }]);
  assert.deepEqual(searchAddSourceList(model, "a test"), { kind: "no-match", query: "a test" });
  const developer = searchAddSourceList(model, "a test", true);
  assert.equal(developer.kind, "rows");
  assert.equal(developer.blocked[0]?.displayName, "A test service");
});

test("a search that matches only sources in development says they are hidden until the switch is on", () => {
  const model = build({}, [{ ...ynab, publicTier: "development" }, amazon]);
  assert.deepEqual(searchAddSourceList(model, "ynab"), { kind: "hidden", query: "ynab" });
  assert.equal(searchAddSourceList(model, "ynab", true).kind, "rows");
  assert.equal(searchAddSourceList(model, "unlisted").kind, "no-match");
});

test("a source whose tier is unknown is not promised behind a switch", () => {
  const model = build({}, [{ ...ynab, publicTier: "unknown" }]);
  assert.equal(searchAddSourceList(model, "ynab").kind, "no-match");
});

test("View accounts opens the account list when more than one account is saved", () => {
  const model = build({ whoop: ["cin_a", "cin_b"] }, [whoop]);
  assert.equal(model.rows[0]?.accountCount, 2);
  assert.deepEqual(model.rows[0]?.action, { href: "/data-sources?source_connector=whoop", label: "View accounts" });
});

test("known missing key storage blocks a key service before its package downloads", () => {
  const model = buildAddSourceList({
    catalog: [ynab],
    catalogTransientlyUnavailable: false,
    existingAccountsUnavailable: false,
    existingConnectionIds: {},
    keyStorage: { settings: ["PDPP_CREDENTIAL_ENCRYPTION_KEY_FILE"], state: "needs_config" },
    lifecycleFor: () => notInstalled("ynab"),
  });
  assert.equal(model.rows.length, 0);
  // Not confirmed as the person who runs the server: told whom to ask, shown no setup link.
  assert.equal(model.blocked[0]?.block?.message, "This server is not set up to store sign-in keys yet. Ask an admin.");
  assert.deepEqual(model.blocked[0]?.block?.links, []);
});

test("the server’s answer that the person runs it gives the setup link and the setting names", () => {
  const model = buildAddSourceList({
    catalog: [ynab],
    catalogTransientlyUnavailable: false,
    existingAccountsUnavailable: false,
    existingConnectionIds: {},
    keyStorage: { settings: ["PDPP_CREDENTIAL_ENCRYPTION_KEY_FILE"], state: "needs_config", youRunThisServer: true },
    lifecycleFor: () => notInstalled("ynab"),
  });
  assert.equal(model.blocked[0]?.block?.message, "This server is not set up to store sign-in keys yet.");
  assert.equal(model.blocked[0]?.block?.links[0]?.label, "Open setup guide");
  assert.deepEqual(model.blocked[0]?.block?.settings, ["PDPP_CREDENTIAL_ENCRYPTION_KEY_FILE"]);
});

test("missing secure storage blocks a browser service that requires saved sign-in details", () => {
  const model = buildAddSourceList({
    catalog: [{ ...chase, requiresCredentialStorage: true }, amazon],
    catalogTransientlyUnavailable: false,
    existingAccountsUnavailable: false,
    existingConnectionIds: {},
    keyStorage: { settings: [], state: "needs_config" },
    lifecycleFor: (entry) => installed(entry.connectorKey),
  });
  assert.deepEqual(model.rows.map((row) => row.connectorKey), ["amazon"]);
  assert.ok(model.blocked[0]?.block?.message.includes("store sign-in details"));
});

test("saved development sources remain visible when they match search", () => {
  const model = build({ whoop: ["cin_w"] }, [{ ...whoop, publicTier: "development" }, amazon]);
  const result = searchAddSourceList(model, "amazon", true);
  assert.equal(result.kind, "rows");
  if (result.kind === "rows") assert.deepEqual(result.rows.map(row => row.displayName), ["Amazon"]);
  const saved = searchAddSourceList(model, "whoop");
  assert.equal(saved.kind, "rows");
  if (saved.kind === "rows") assert.deepEqual(saved.rows.map(row => row.displayName), ["WHOOP"]);
});

test("Add rows show the name the catalog supplies", () => {
  const entries = [0, 1, 2].map((index) => ({ ...amazon, connectorKey: `example-${index}`, displayName: `Example ${index}` }));
  const names = build({}, entries).rows.map(row => row.displayName);
  assert.deepEqual(names, ["Example 0", "Example 1", "Example 2"]);
});

test("search uses the service and way labels shown in the grouped list", () => {
  const original = build();
  const [first] = original.rows;
  assert.ok(first);
  const row = { ...first, publicTier: "supported" as const, displayName: "Browser setup", serviceName: "Acme", way: { title: "Full export", summary: "Copy an archive" } };
  const model = { ...original, rows: [row], blocked: [] };
  for (const query of ["Acme", "full export", "Browser setup"]) {
    const result = searchAddSourceList(model, query);
    assert.equal(result.kind, "rows");
    if (result.kind === "rows") assert.deepEqual(result.rows, [row]);
  }
  const development = { ...model, rows: [{ ...row, accountCount: 0, publicTier: "development" as const }] };
  assert.equal(searchAddSourceList(development, "Acme").kind, "hidden");
  assert.equal(searchAddSourceList(development, "Acme", true).kind, "rows");
});

const published = new URL("../../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/", import.meta.url);
function shippedCatalog() {
  const manifests: CatalogManifestLike[] = readdirSync(published, { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => new URL(`${entry.name}/manifest.json`, published)).filter(path => existsSync(path))
    .map(path => JSON.parse(readFileSync(path, "utf8")) as CatalogManifestLike);
  assert.ok(manifests.length > 0, "the test must exercise the shipped catalog");
  // Retain the package facts, but cover the flat-catalog fallback when service IDs are not supplied.
  return buildOwnerConnectorCatalog(manifests, []).map(entry => ({ ...entry, serviceId: undefined, serviceName: undefined }));
}

test("missing catalog labels fall back to the same service name as Sources", () => {
  const entry = shippedCatalog().find((item) => item.connectorKey === "oura-browser");
  assert.ok(entry);
  const model = build({}, [{ ...entry, displayName: "", publicTier: "supported" }]);
  const row = [...model.rows, ...model.blocked].find((item) => item.connectorKey === entry.connectorKey);
  assert.equal(row?.catalogLabel, "Oura Browser");
});

test("published Add rows with the same service name have distinguishable ways", () => {
  const model = build({}, shippedCatalog());
  const seen = new Set<string>();
  for (const row of [...model.rows, ...model.blocked].filter(row => row.publicTier !== "development")) {
    const key = JSON.stringify([row.displayName, row.collisionWay?.title ?? row.method]);
    assert.ok(!seen.has(key), `indistinguishable catalog rows: ${key}`);
    seen.add(key);
  }
});

test("two shipped ways retain the service name, browser-first order, search, and a distinct accessible name", () => {
  const pair = shippedCatalog().filter(entry => ["oura-browser", "oura"].includes(entry.connectorKey));
  assert.equal(pair.length, 2);
  // Test both ways visible, independently of the API way's shipped development visibility.
  const model = build({}, pair.map(entry => ({ ...entry, publicTier: "supported" })));
  const all = [...model.rows, ...model.blocked];
  const byWay = all.filter(row => row.displayName === "Oura");
  assert.equal(byWay.length, 2);
  assert.equal(byWay.find(row => row.connectorKey === "oura-browser")?.collisionWay?.title, "From your signed-in browser");
  assert.equal(byWay.find(row => row.connectorKey === "oura")?.collisionWay?.title, "With a key");
  assert.equal(byWay.find(row => row.connectorKey === "oura-browser")?.collisionWay?.accessibleName, "Oura, from your signed-in browser");
  assert.deepEqual(byWay.map(row => row.connectorKey), ["oura-browser", "oura"], "browser way comes first in the returned rows");
  const found = searchAddSourceList(model, "oura");
  assert.equal(found.kind, "rows");
  if (found.kind === "rows") assert.deepEqual([...found.rows, ...found.blocked].map(row => row.connectorKey).sort(), ["oura", "oura-browser"]);
});

test("the visible browser way stays labeled when the other way is hidden or already connected", () => {
  const pair = shippedCatalog().filter(entry => ["oura-browser", "oura"].includes(entry.connectorKey));
  const install = build({ oura: ["existing-fixture-account"] }, pair);
  const browser = [...install.rows, ...install.blocked].find(row => row.connectorKey === "oura-browser");
  assert.equal(browser?.collisionWay?.title, "From your signed-in browser");
  assert.equal(browser?.accountCount, 0);
});

// Ranking a row reads its display name once; a getter counts each ranking without changing the row.
// Read the count straight after the search, before any assertion reads the names.
function countedRows(rows: readonly import("./add-source-list-model.ts").AddSourceRow[]) {
  const counter = { ranks: 0 };
  const counted = rows.map((row) => {
    const copy = { ...row };
    const { displayName } = row;
    Object.defineProperty(copy, "displayName", { enumerable: true, get: () => { counter.ranks += 1; return displayName; } });
    return copy;
  });
  return { counted, counter };
}
function finderRow(displayName: string, extra: Partial<import("./add-source-list-model.ts").AddSourceRow> = {}) {
  const [first] = build().rows;
  assert.ok(first);
  return { ...first, publicTier: "supported" as const, serviceName: null, way: undefined, method: null, connectorKey: `k-${displayName}-${extra.way?.title ?? ""}`, displayName, ...extra };
}

test("a nonempty query ranks each row once and orders exact, prefix and substring matches with ties in input order", () => {
  const rows = [
    finderRow("Notebook"), // name contains the query: 3
    finderRow("Note"), // exact name: 4
    finderRow("Keynote"), // name contains the query: 3
    finderRow("Plain", { way: { title: "Note", summary: "s" } }), // exact way: 2
    finderRow("Other", { way: { title: "Take notes", summary: "s" } }), // way contains the query: 1
    finderRow("NOTE"), // exact name, later in input: 4
    finderRow("Zed", { method: "Notes app" }), // matches by method only: 0
    finderRow("Unrelated"),
  ];
  const { counted, counter } = countedRows(rows);
  const model = { ...build(), rows: counted, blocked: [] };
  const result = searchAddSourceList(model, "  Note ");
  const ranks = counter.ranks;
  // Changed expression: scoreOf(row), read by the filter and by the sort.
  assert.equal(result.kind, "rows");
  if (result.kind === "rows") {
    assert.deepEqual(result.rows.map((row) => row.displayName), ["Note", "NOTE", "Notebook", "Keynote", "Plain", "Other", "Zed"]);
  }
  assert.equal(ranks, rows.length, "each candidate is ranked once for the query");
});

test("an empty query keeps every shown row in model order, projected, without ranking", () => {
  const rows = [
    finderRow("Bravo"),
    finderRow("Alpha", { publicTier: "development", accountCount: 1, hasKnownAccounts: true, accountHref: "/data-sources/x" }),
    finderRow("Charlie", { publicTier: "development", accountCount: 0, hasKnownAccounts: false }),
    finderRow("Delta", { group: "file" }),
  ];
  const { counted, counter } = countedRows(rows);
  const model = { ...build(), rows: counted, blocked: [] };
  for (const query of ["", "   "]) {
    counter.ranks = 0;
    // Branch: `if (!needle)` in matchingRows.
    const result = searchAddSourceList(model, query);
    const ranks = counter.ranks;
    assert.equal(result.kind, "rows");
    if (result.kind !== "rows") continue;
    assert.deepEqual(result.rows.map((row) => row.displayName), ["Bravo", "Alpha", "Delta"], "a hidden tier with no account is left out");
    assert.deepEqual(result.rows[1]?.action, { href: "/data-sources/x", label: "View accounts" }, "the switch-off projection still applies");
    // No ranking or sorting: three name reads are the empty-name check on the three shown rows,
    // and one is the copy the switch-off projection makes of Alpha.
    assert.equal(ranks, 4);
  }
  // A row with an empty name ranked first under the old sort; it still comes first.
  const withEmpty = { ...model, rows: [finderRow("Bravo"), finderRow("", { serviceName: "" }), finderRow("Alpha")] };
  const first = searchAddSourceList(withEmpty, "");
  assert.equal(first.kind, "rows");
  if (first.kind === "rows") assert.deepEqual(first.rows.map((row) => row.displayName), ["", "Bravo", "Alpha"]);
});

test("an empty catalog gives an empty list with no query and no-match with one", () => {
  const empty = { ...build(), rows: [], blocked: [] };
  assert.deepEqual(searchAddSourceList(empty, ""), { blocked: [], kind: "rows", rows: [] });
  assert.deepEqual(searchAddSourceList(empty, "acme"), { kind: "no-match", query: "acme" });
});

test("the hidden-match check reuses the scores of the match pass", () => {
  const rows = ["Acme Mail", "Acme Files", "Other"].map((name) => finderRow(name, { publicTier: "development", accountCount: 0, hasKnownAccounts: false }));
  const { counted, counter } = countedRows(rows);
  const model = { ...build(), rows: counted, blocked: [] };
  // Changed expression: scoreOf(row) in the hidden check.
  assert.deepEqual(searchAddSourceList(model, "acme"), { kind: "hidden", query: "acme" });
  assert.ok(counter.ranks <= rows.length, `ranked ${counter.ranks} times for ${rows.length} rows`);
  counter.ranks = 0;
  assert.deepEqual(searchAddSourceList(model, "zzz"), { kind: "no-match", query: "zzz" });
  assert.ok(counter.ranks <= rows.length);
});

test("blocked rows rank and order the same way as offered rows", () => {
  // The search reads only names, ways and tiers, so these stand in for rows the catalog blocked.
  const blocked = [finderRow("Mail Box"), finderRow("Mail"), finderRow("Box Mail")];
  const { counted, counter } = countedRows(blocked);
  const result = searchAddSourceList({ ...build(), rows: [], blocked: counted }, "mail");
  const ranks = counter.ranks;
  assert.equal(result.kind, "rows");
  if (result.kind === "rows") assert.deepEqual(result.blocked.map((row) => row.displayName), ["Mail", "Mail Box", "Box Mail"]);
  assert.equal(ranks, blocked.length);
});
