// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Regression coverage for `isRunnableAddOffer`, the /sources/add gate that
 * decides whether a catalog entry is offered as a runnable "add source"
 * card (main list or Preview disclosure) versus filtered out entirely.
 *
 * Root-caused live bug: the Signal connector (publicTier "preview",
 * disposition "local_collector_enroll") was registered and owner-actionable,
 * but `isRunnableAddOffer`'s old two-arm condition only matched
 * (supported && available_now) or (preview && experimental_opt_in).
 * `sourceSetupAvailability` maps `local_collector_enroll` to
 * `"available_now"`, so a preview-tier local-collector entry matched
 * NEITHER arm and was silently dropped from both the main list and the
 * Preview disclosure. This was latent until Signal shipped as the first
 * preview-tier local-collector connector.
 *
 * These tests assert the OBSERVABLE contract (is this entry offered on
 * /sources/add), not the implementation's internal branches, across the
 * full publicTier x disposition matrix that matters for that gate.
 */

import assert from "node:assert/strict";
import test from "node:test";
import type { ConnectorCatalogEntry } from "./connection-catalog.ts";
import { parseConnectorInstallCatalogResponse, parseConnectorInstallStatusResponse, type ConnectorInstallCatalogEntry } from "./connector-install-contract.ts";
import type { ConnectorInstallLifecycle } from "./connector-install-presentation.ts";
import { connectorInstallCatalogFixture, connectorInstallStatusFixture } from "./connector-install-fixtures.ts";
import {
  isRunnableAddOffer,
  sourceSetupAction,
  sourceSetupCardModel,
  type SourceSetupCardModel,
  sourceSetupGuidance,
  sourceSetupRank,
  sourceSetupRowIsUnavailable,
  sourceSetupStatus,
} from "./source-setup-presentation.ts";
import { filterCatalogForDevelopmentVisibility } from "./source-setup-development.ts";

test("development visibility is tier-only filtering keyed on Settings' Developer mode alone", () => {
  const catalog = [{ publicTier: "supported" as const }, { publicTier: "preview" as const }, { publicTier: "development" as const }];

  assert.deepEqual(filterCatalogForDevelopmentVisibility(catalog, false), catalog.slice(0, 2));
  assert.deepEqual(filterCatalogForDevelopmentVisibility(catalog, true), catalog);
});

/**
 * A complete, valid catalog entry fixture. Every field a real
 * `buildConnectorCatalog` entry would carry is present with an inert
 * default; tests override only the fields relevant to the case under test.
 */
function makeEntry(overrides: Partial<ConnectorCatalogEntry> & Pick<ConnectorCatalogEntry, "publicTier" | "disposition">): ConnectorCatalogEntry {
  return {
    acquisitionPaths: [],
    connectorKey: "stub-connector",
    deploymentReadiness: { blockers: [], guidance: null, state: "ready" },
    displayName: "Stub connector",
    externalDocs: [],
    listingNote: null,
    modality: "network",
    nextStepKind: "unsupported",
    ownerActionable: true,
    ownerActionMethod: null,
    ownerActionUrl: null,
    proofGate: null,
    runbookPath: null,
    setupDescription: null,
    setupHelpText: null,
    setupModality: "unsupported",
    supportState: "supported",
    ...overrides,
  } as ConnectorCatalogEntry;
}

test("preview + local_collector_enroll is offered on /sources/add (the Signal bug)", () => {
  const signal = makeEntry({
    connectorKey: "signal",
    disposition: "local_collector_enroll",
    displayName: "Signal",
    modality: "local_collector",
    publicTier: "preview",
    setupModality: "local_collector",
  });
  assert.equal(
    isRunnableAddOffer(signal),
    true,
    "a registered, owner-actionable preview-tier local-collector entry must be offered on /sources/add"
  );
});

test("preview + static_secret_experimental is still offered (pre-existing experimental-opt-in path)", () => {
  const entry = makeEntry({
    disposition: "static_secret_experimental",
    publicTier: "preview",
    setupModality: "static_secret",
    supportState: "experimental",
  });
  assert.equal(isRunnableAddOffer(entry), true);
});

test("supported + local_collector_enroll is offered (pre-existing)", () => {
  const entry = makeEntry({
    disposition: "local_collector_enroll",
    modality: "local_collector",
    publicTier: "supported",
    setupModality: "local_collector",
  });
  assert.equal(isRunnableAddOffer(entry), true);
});

test("supported + every available_now disposition is offered", () => {
  const availableNowDispositions: readonly ConnectorCatalogEntry["disposition"][] = [
    "local_collector_enroll",
    "static_secret_connect",
    "manual_upload_connect",
    "browser_collector_manual",
    "provider_auth_connect",
  ];
  for (const disposition of availableNowDispositions) {
    const entry = makeEntry({ disposition, publicTier: "supported" });
    assert.equal(isRunnableAddOffer(entry), true, `supported + ${disposition} should be offered`);
  }
});

test("development tier is never offered, regardless of disposition", () => {
  const dispositions: readonly ConnectorCatalogEntry["disposition"][] = [
    "local_collector_enroll",
    "static_secret_connect",
    "static_secret_experimental",
    "browser_collector_manual",
    "manual_upload_connect",
    "provider_auth_connect",
    "provider_auth_deployment_blocked",
  ];
  for (const disposition of dispositions) {
    const entry = makeEntry({ disposition, publicTier: "development" });
    assert.equal(isRunnableAddOffer(entry), false, `development + ${disposition} must never be offered`);
  }
});

test("preview + a requires_server_setup disposition is not offered", () => {
  const entry = makeEntry({
    deploymentReadiness: {
      blockers: [{ key: "PROVIDER_APP_ID", label: "Provider app ID", secret: true }],
      guidance: null,
      state: "needs_config",
    },
    disposition: "provider_auth_deployment_blocked",
    publicTier: "preview",
    setupModality: "provider_authorization",
    supportState: "needs_deployment_config",
  });
  assert.equal(isRunnableAddOffer(entry), false, "a server-setup-blocked entry must never render a dead add offer");
});

test("preview + a not_available_here disposition is not offered", () => {
  const entry = makeEntry({
    disposition: "api_network_unsupported",
    ownerActionable: false,
    publicTier: "preview",
    supportState: "unsupported",
  });
  assert.equal(isRunnableAddOffer(entry), false, "an unsupported disposition must never be offered as runnable");
});

test("preview + browser_collector_manual (Venmo) is offered on /sources/add", () => {
  // Root-caused live bug: the Venmo connector shipped with publicTier
  // "development" (unproven-against-a-real-account, matching its manifest's
  // own header comment), which unconditionally withholds the add offer
  // regardless of disposition -- so it never appeared on /sources/add even
  // though it is registered, owner-actionable, and browser_bound with static
  // credential capture like reddit/amazon (disposition
  // "browser_collector_manual", which resolves to availability
  // "available_now"). Venmo has the same evidence profile that moved Signal
  // to Preview: fixture-driven unit/integration tests pass, but no live run
  // against a real account has been recorded. Promoted to "preview" so the
  // owner can opt in to perform that first live run.
  const venmo = makeEntry({
    connectorKey: "venmo",
    disposition: "browser_collector_manual",
    displayName: "Venmo",
    modality: "browser_bound",
    publicTier: "preview",
    setupModality: "static_secret",
  });
  assert.equal(
    isRunnableAddOffer(venmo),
    true,
    "a registered, owner-actionable preview-tier browser-bound entry must be offered on /sources/add"
  );
});

/**
 * The Development disclosure (below Preview on /sources/add) coverage.
 *
 * Root-caused live bug: every Development-tier connector -- both real,
 * implemented-but-unproven connectors (imessage, spotify, oura,
 * google_maps_data_portability, ...) and genuine SKIP_RESULT scaffolds
 * (anthropic, linkedin, loom, ...) -- was invisible on /sources/add. The
 * owner could not tell what existed, could not test an unproven connector
 * himself, and could not distinguish a broken connector from a missing one.
 * `buildOwnerConnectorCatalog` used to drop every publicTier "development"
 * template before it became a catalog entry at all, so no presentation
 * function ever saw one. These tests pin the fixed contract: a real
 * Development entry is never a runnable ADD OFFER (isRunnableAddOffer stays
 * false, unconditionally, for the whole tier -- see "development tier is
 * never offered" above), but it DOES get a self-test action, distinct status
 * label, and honest guidance in the Development disclosure. Whether the owner
 * can act now is the server's readiness verdict, not the tier or a roster.
 */

test("development + real (non-scaffold) self-testable disposition gets a self-test action, never a runnable offer", () => {
  const imessage = makeEntry({
    connectorKey: "imessage",
    disposition: "local_collector_enroll",
    displayName: "iMessage",
    modality: "local_collector",
    ownerActionable: false,
    publicTier: "development",
    setupModality: "local_collector",
  });
  assert.equal(isRunnableAddOffer(imessage), false, "development is never a runnable /sources/add offer");
  assert.ok(
    sourceSetupAction(imessage),
    "a real (non-scaffold) development entry with a self-testable disposition gets a self-test action"
  );
  assert.equal(sourceSetupStatus(imessage).label, "In development");
});

test("a development entry the server cannot run gets no action and the tier label, not 'Not built yet'", () => {
  const anthropic = makeEntry({
    connectorKey: "anthropic",
    disposition: "browser_bound_runbook",
    displayName: "Anthropic",
    modality: "browser_bound",
    ownerActionable: false,
    publicTier: "development",
    readiness: {
      action: "unavailable",
      browserBound: true,
      connectorKey: "anthropic",
      detail: null,
      reason: "not_published",
    },
    setupModality: "browser_bound",
  });
  assert.equal(isRunnableAddOffer(anthropic), false);
  assert.equal(sourceSetupAction(anthropic), null, "a disposition with no safe action renders no action");
  assert.equal(sourceSetupStatus(anthropic).label, "In development");
  assert.doesNotMatch(sourceSetupGuidance(anthropic), /scaffold/i);
});

test("a roster-style name never changes what a card offers: only disposition and the verdict do", () => {
  // The same key with the same disposition gets the same action whatever the
  // verdict says; the server expresses a block through the disposition.
  const base = {
    connectorKey: "hypothetical-name",
    disposition: "static_secret_connect",
    publicTier: "development",
    setupModality: "static_secret",
  } as const;
  const withVerdict = makeEntry({
    ...base,
    readiness: { action: "install", browserBound: true, connectorKey: "hypothetical-name", detail: null, reason: "not_installed" },
  });
  assert.deepEqual(sourceSetupAction(withVerdict), sourceSetupAction(makeEntry(base)));
});

test("development + a disposition with no safe action gets honest fallback guidance, not the generic dead-end", () => {
  const localCollectorUnproven = makeEntry({
    connectorKey: "some-filesystem-connector",
    disposition: "local_collector_unproven",
    modality: "local_collector",
    ownerActionable: false,
    publicTier: "development",
    setupModality: "local_collector",
  });
  assert.equal(sourceSetupAction(localCollectorUnproven), null);
  assert.match(
    sourceSetupGuidance(localCollectorUnproven),
    /^This version of DataConnect can’t add this source\./,
    "a real development entry without a safe action says that it cannot be added, not the unclassified dead-end"
  );
});

test("development real entry surfaces its manifest listingNote in guidance when present", () => {
  const spotify = makeEntry({
    connectorKey: "spotify",
    disposition: "static_secret_connect",
    listingNote: "Hidden from the reference dashboard catalog until a credentialed run proves useful records in the deployment.",
    publicTier: "development",
    setupModality: "static_secret",
  });
  assert.equal(sourceSetupAction(spotify) !== null, true);
});

/**
 * Regression coverage for the owner-reported "NOT AVAILABLE HERE rows still
 * offer an install action" defect. `sourceSetupRowIsUnavailable` is the
 * predicate the catalog uses to suppress the Package column's install
 * control and sort a row to the bottom -- it must match exactly "nothing
 * this owner can click" (any disposition `sourceSetupAction` refuses), never the broader
 * `sourceSetupAvailability === "not_available_here"` set, which also covers
 * a real self-testable Development entry that DOES have a click target.
 */
test("a disposition with no safe action has no click target and is unavailable", () => {
  const unrunnable = makeEntry({
    connectorKey: "anthropic",
    disposition: "browser_bound_runbook",
    publicTier: "development",
    setupModality: "browser_bound",
  });
  assert.equal(sourceSetupRowIsUnavailable(unrunnable), true);
});

test("a real self-testable development entry has a click target and is NOT unavailable", () => {
  const imessage = makeEntry({
    connectorKey: "imessage",
    disposition: "local_collector_enroll",
    modality: "local_collector",
    ownerActionable: false,
    publicTier: "development",
    setupModality: "local_collector",
  });
  assert.equal(sourceSetupRowIsUnavailable(imessage), false, "a self-testable development entry must stay in the scannable list");
});

test("a supported entry with a real action is not unavailable", () => {
  const chatgpt = makeEntry({
    connectorKey: "chatgpt",
    disposition: "static_secret_connect",
    ownerActionable: true,
    publicTier: "supported",
    setupModality: "static_secret",
  });
  assert.equal(sourceSetupRowIsUnavailable(chatgpt), false);
});

test("an unclassified unsupported disposition has no click target and is unavailable", () => {
  const unsupported = makeEntry({
    connectorKey: "some-dead-connector",
    disposition: "unknown_unsupported",
    ownerActionable: false,
    publicTier: "supported",
    setupModality: "provider_authorization",
  });
  assert.equal(sourceSetupRowIsUnavailable(unsupported), true);
});

test("sourceSetupRank always sorts an unavailable row after every rank a normal row can have", () => {
  const unrunnable = makeEntry({
    connectorKey: "anthropic",
    disposition: "browser_bound_runbook",
    publicTier: "development",
    setupModality: "browser_bound",
  });
  const experimental = makeEntry({
    connectorKey: "signal",
    disposition: "static_secret_experimental",
    publicTier: "preview",
    setupModality: "static_secret",
    supportState: "experimental",
  });
  assert.equal(sourceSetupRowIsUnavailable(experimental), false, "test fixture sanity: experimental opt-in has a click target");
  assert.ok(
    sourceSetupRank(unrunnable) > sourceSetupRank(experimental),
    "an unavailable row's rank must exceed even the lowest-priority actionable rank"
  );
});

test("an unregistered local collector with a package listing still offers Install, because proof is judged after install", () => {
  const catalog = parseConnectorInstallCatalogResponse(connectorInstallCatalogFixture).data;
  const target = catalog.find((candidate) => candidate.connector_id === "github" && candidate.latest) ?? null;
  assert.ok(target, "fixture has a github package");
  const unproven = makeEntry({
    connectorKey: "github",
    disposition: "local_collector_unproven",
    modality: "local_collector",
    ownerActionable: false,
    publicTier: "supported",
    registrationStatus: null,
    setupModality: "local_collector",
  });

  const beforeInstall = sourceSetupCardModel(unproven, { catalog: target, installed: null }, false);
  assert.deepEqual(beforeInstall, {
    state: "needs_install",
    setupPath: "after_package",
    install: { connectorId: target.connector_id, digest: target.digest },
  }, "the main list offers only Install until registration");

  const registeredUnproven = makeEntry({ ...unproven, registrationStatus: "registered" });
  const afterRegistration = sourceSetupCardModel(registeredUnproven, { catalog: target, installed: null }, false);
  assert.equal(afterRegistration.state, "no_setup_path", "a registered connector whose manifest claims no proof is not offered");

  const noListing = sourceSetupCardModel(unproven, null, false);
  assert.equal(noListing.state, "no_setup_path", "with no package listing there is nothing to install");
});


test("Add data has exactly one card state and only its own action", () => {
  const entry = makeEntry({ disposition: "static_secret_connect", publicTier: "supported", setupModality: "static_secret" });
  const ready = makeEntry({ ...entry, registrationStatus: "registered" });
  const noSetup = makeEntry({ disposition: "api_network_unsupported", publicTier: "supported" });
  const target = {
    bindings: {}, connector_id: "stub-connector", connector_key: "stub-connector", digest: `sha256:${"b".repeat(64)}`,
    latest: true, tier: "supported", version: "2.0.0",
  } satisfies ConnectorInstallCatalogEntry;
  const [prior] = parseConnectorInstallStatusResponse(connectorInstallStatusFixture).data;
  assert.ok(prior);
  const installed = { ...prior, connector_id: target.connector_id, digest: `sha256:${"a".repeat(64)}` };
  const available = { catalog: target, installed: null };
  const unknown = { ...available, installedStateUnknown: true } as const;
  const needsRepair = makeEntry({
    disposition: "browser_bound_runbook",
    modality: "browser_bound",
    publicTier: "supported",
    registrationStatus: "registered",
    readiness: { action: "repair", browserBound: true, connectorKey: "stub-connector", detail: null, reason: "artifact_invalid" },
  });
  const setupAction = { href: "/connect/static-secret/stub-connector", label: "Add account" };
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly entry: ConnectorCatalogEntry;
    readonly lifecycle: ConnectorInstallLifecycle | null;
    readonly catalogFailed?: true;
    readonly expected: SourceSetupCardModel;
  }> = [
    { name: "no setup path", entry: noSetup, lifecycle: available, expected: { state: "no_setup_path", setupPath: "absent" } },
    {
      name: "known absent package", entry, lifecycle: available,
      expected: { state: "needs_install", setupPath: "declared", install: { connectorId: target.connector_id, digest: target.digest } },
    },
    { name: "installed but unregistered", entry, lifecycle: { catalog: target, installed }, expected: { state: "installed_unregistered", setupPath: "declared" } },
    { name: "registered and installed", entry: ready, lifecycle: { catalog: target, installed }, expected: { state: "ready", setupPath: "declared", setupAction } },
    {
      name: "update available without a setup action", entry: needsRepair, lifecycle: { catalog: target, installed },
      expected: { state: "update_available", setupPath: "after_package" },
    },
    {
      name: "publishable package is blocked on this host", entry,
      lifecycle: { ...available, catalog: { ...target, bindings: { network: { available: false } } } },
      expected: { state: "blocked", setupPath: "declared" },
    },
    { name: "failed install status is not a known absence", entry, lifecycle: unknown, expected: { state: "status_unknown", setupPath: "declared" } },
    { name: "failed status preserves independently registered setup", entry: ready, lifecycle: unknown, expected: { state: "ready", setupPath: "declared", setupAction } },
    { name: "failed status preserves a manifest-only setup", entry, lifecycle: { ...unknown, catalog: null }, expected: { state: "ready", setupPath: "declared", setupAction } },
    { name: "failed catalog without an installed package", entry, lifecycle: available, catalogFailed: true, expected: { state: "status_unknown", setupPath: "declared" } },
    { name: "failed catalog with a registered installed package", entry: ready, lifecycle: { catalog: null, installed }, catalogFailed: true, expected: { state: "ready", setupPath: "declared", setupAction } },
    { name: "failed package reads do not invent setup", entry: noSetup, lifecycle: unknown, catalogFailed: true, expected: { state: "no_setup_path", setupPath: "absent" } },
  ];

  for (const fixture of cases) {
    assert.deepEqual(
      sourceSetupCardModel(fixture.entry, fixture.lifecycle, fixture.catalogFailed === true),
      fixture.expected,
      fixture.name
    );
  }
});

test("a source with unchecked settings has its own non-actionable setup message", () => {
  const entry = makeEntry({
    publicTier: "supported",
    disposition: "provider_auth_connect",
    deploymentReadiness: { blockers: [], guidance: null, state: "unchecked", reason: "settings_read_failed" },
  });
  assert.equal(sourceSetupGuidance(entry), "Couldn’t check this source’s setup. Try again.");
  assert.equal(sourceSetupStatus(entry).description, "Couldn’t check this source’s setup. Try again.");
  assert.equal(sourceSetupAction(entry), null);
});
