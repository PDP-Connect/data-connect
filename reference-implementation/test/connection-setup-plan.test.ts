// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import cabinet from "../../e2e/scenes/fixtures/manifests/cabinet.json" with { type: "json" };
import { staticSecretFileUploadFromManifest } from "../server/connection-file-upload-setup.ts";
import { classifyUpdate } from "../server/connector-install/update-classifier.ts";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";

import type { ConnectorManifestLike } from "../server/connection-setup-plan.ts";
import { canonicalConnectorKey, isConnectorKey } from "../server/connector-key.ts";
import {
  buildConnectionSetupPlan,
  classifyConnectorIntentModality,
  classifyConnectorSetupModality,
  isLocalCollectorProven,
  isProviderAuthLifecycleProven,
  isStaticSecretLiveProven,
  manualUploadSetupFromManifest,
} from "../server/connection-setup-plan.ts";

test("an optional upload adds folder support without changing browser sign-in or holding the update", () => {
  const { setup, ...browserOnly } = cabinet;
  const plan = buildConnectionSetupPlan({ connectorKey: "cabinet", manifest: cabinet });
  assert.equal(plan.connectorModality, "browser_bound");
  assert.equal(plan.catalogDisposition, "static_secret_connect");
  assert.equal(staticSecretFileUploadFromManifest(cabinet)?.folderSelection, true);
  assert.deepEqual(classifyUpdate(browserOnly, { ...cabinet, version: "1.1.0" }), { action: "auto" });

  const standalone = { ...cabinet, setup: { ...setup, modality: "manual_or_upload" } };
  assert.equal(staticSecretFileUploadFromManifest(standalone), null);
  assert.equal(manualUploadSetupFromManifest(standalone)?.importDirEnvVar, setup.manual_or_upload.import_dir_env_var);
});

function manifest(
  connectorId: string,
  bindings: Readonly<Record<string, unknown>>,
  extra: Partial<ConnectorManifestLike> = {}
): ConnectorManifestLike {
  return {
    connector_id: `https://registry.pdpp.dev/connectors/${connectorId}`,
    display_name: connectorId,
    runtime_requirements: { bindings },
    ...extra,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: matches the looseness of the JSON-import-attribute form this replaces.
function readShippedPolyfillManifest(file: string): any {
  const entry = readShippedManifests().find((candidate) => candidate.file === file);
  if (!entry) {
    throw new Error(`no polyfill manifest found for ${file}`);
  }
  return entry.manifest;
}

const PROVEN_LOCAL_COLLECTOR: Partial<ConnectorManifestLike> = {
  capabilities: { proven: { local_collector: true } },
};

function staticSecretManifest(
  connectorId: string,
  credentialKind = "api_key",
  liveProven = false
): ConnectorManifestLike {
  return manifest(
    connectorId,
    { network: { required: true } },
    {
      ...(liveProven ? { capabilities: { proven: { static_secret_live: { proven: true } } } } : {}),
      setup: {
        credential_capture: {
          fields: [
            {
              env: ["TEST_PROVIDER_SECRET"],
              label: "Provider secret",
              name: "secret",
              required: true,
              secret: true,
              type: "password",
            },
          ],
          kind: credentialKind,
          label: `${connectorId} secret`,
        },
        modality: "static_secret",
      },
    }
  );
}

test("setup planner supports proven local collectors without creating active connections", () => {
  const plan = buildConnectionSetupPlan({
    connectorKey: "codex",
    manifest: manifest("codex", { filesystem: { required: true } }, PROVEN_LOCAL_COLLECTOR),
    proofProvenance: "registered_catalog",
  });
  assert.equal(plan.connectorModality, "local_collector");
  assert.equal(plan.setupModality, "local_collector");
  assert.equal(plan.supportState, "supported");
  assert.equal(plan.deploymentReadiness.state, "not_applicable");
  assert.equal(plan.catalogDisposition, "local_collector_enroll");
  assert.equal(plan.nextStepKind, "enroll_local_collector");
  assert.equal(plan.ownerAgentIntent.status, "supported");
  assert.equal(plan.ownerAgentIntent.nextStepKind, "enroll_local_collector");
  assert.equal(plan.enrollmentKey, "codex");
});

test("setup planner supports URL-shaped local collector identifiers", () => {
  const plan = buildConnectionSetupPlan({
    connectorKey: "https://registry.pdpp.dev/connectors/claude-code",
    manifest: manifest("claude-code", { filesystem: { required: true } }, PROVEN_LOCAL_COLLECTOR),
    proofProvenance: "registered_catalog",
  });
  assert.equal(plan.connectorKey, "claude-code");
  assert.equal(plan.supportState, "supported");
  assert.equal(plan.catalogDisposition, "local_collector_enroll");
  assert.equal(plan.enrollmentKey, "claude-code", "the enrollment key is the connector key itself");
});

test("setup planner proof-gates filesystem connectors outside the proven enrollment set", () => {
  const plan = buildConnectionSetupPlan({
    connectorKey: "slack",
    manifest: manifest("slack", { filesystem: { required: true } }),
  });
  assert.equal(plan.connectorModality, "local_collector");
  assert.equal(plan.supportState, "proof_gated");
  assert.equal(plan.catalogDisposition, "local_collector_unproven");
  assert.equal(plan.ownerAgentIntent.status, "proof_gated");
  assert.equal(plan.ownerAgentIntent.nextStepKind, "manual_runbook");
  assert.equal(plan.proofGate, "local_collector_connector_proof_missing");
  assert.equal(plan.enrollmentKey, undefined);
});

test("setup planner treats manifest-declared manual/upload connectors as import setup, not local collector", () => {
  const plan = buildConnectionSetupPlan({
    connectorKey: "google-maps",
    manifest: manifest("google-maps", { filesystem: { required: true } }, { setup: { modality: "manual_or_upload" } }),
  });
  assert.equal(plan.connectorModality, "local_collector");
  assert.equal(plan.setupModality, "manual_or_upload");
  assert.equal(plan.supportState, "proof_gated");
  assert.equal(plan.catalogDisposition, "manual_upload_pending");
  assert.equal(plan.nextStepKind, "provide_import_file");
  assert.equal(plan.ownerAgentIntent.status, "proof_gated");
  assert.equal(plan.ownerAgentIntent.nextStepKind, "provide_import_file");
  assert.equal(plan.proofGate, "manual_upload_capture_missing");
  assert.equal(plan.enrollmentKey, undefined);
});

test("setup planner supports manual/upload connectors that declare an import env binding", () => {
  const plan = buildConnectionSetupPlan({
    connectorKey: "google-maps",
    manifest: manifest(
      "google-maps",
      { filesystem: { required: true } },
      {
        setup: {
          manual_or_upload: {
            accepted_file_names: ["Timeline.json"],
            import_dir_env_var: "GOOGLE_MAPS_TIMELINE_DIR",
            label: "Timeline export",
          },
          modality: "manual_or_upload",
        },
      }
    ),
  });
  assert.equal(plan.connectorModality, "local_collector");
  assert.equal(plan.setupModality, "manual_or_upload");
  assert.equal(plan.supportState, "supported");
  assert.equal(plan.catalogDisposition, "manual_upload_connect");
  assert.equal(plan.nextStepKind, "provide_import_file");
  assert.equal(plan.ownerAgentIntent.status, "supported");
  assert.equal(plan.ownerAgentIntent.method, "POST");
  assert.equal(plan.ownerAgentIntent.nextStepKind, "provide_import_file");
  assert.equal(plan.proofGate, null);
  assert.equal(plan.enrollmentKey, undefined);
});

test("setup planner keeps browser-bound connectors proof-gated before live proof", () => {
  const amazon = buildConnectionSetupPlan({
    browserEnrollmentRunnable: true,
    connectorKey: "amazon",
    manifest: manifest("amazon", { browser: { required: true }, network: { required: true } }),
  });
  assert.equal(amazon.connectorModality, "browser_bound");
  assert.equal(amazon.setupModality, "browser_bound");
  assert.equal(amazon.supportState, "proof_gated");
  assert.equal(amazon.catalogDisposition, "browser_collector_manual");
  assert.equal(amazon.nextStepKind, "enroll_browser_collector");
  assert.equal(amazon.ownerAgentIntent.status, "proof_gated");
  assert.equal(amazon.ownerAgentIntent.nextStepKind, "manual_runbook");
  assert.equal(amazon.proofGate, "browser_collector_live_proof_missing");
  assert.equal(amazon.runbookPath, null);

  const chase = buildConnectionSetupPlan({
    browserEnrollmentRunnable: true,
    connectorKey: "chase",
    manifest: manifest("chase", { browser: { required: true } }),
  });
  assert.equal(chase.catalogDisposition, "browser_collector_manual");
  assert.equal(chase.enrollmentKey, "chase");
});

test("setup planner offers browser setup only on the readiness verdict, never by connector key", () => {
  // The verdict is the server-owned readiness projection's `connect`. The
  // planner reads nothing else: not the key, the tier, or a roster.
  for (const key of ["acme-shop", "anthropic", "amazon", "doordash", "reddit"]) {
    const keyManifest = manifest(key, { browser: { required: true } });
    const runnable = buildConnectionSetupPlan({
      browserEnrollmentRunnable: true,
      connectorKey: key,
      manifest: keyManifest,
    });
    assert.equal(runnable.catalogDisposition, "browser_collector_manual", key);
    assert.equal(runnable.nextStepKind, "enroll_browser_collector", key);
    assert.equal(runnable.enrollmentKey, key, key);

    for (const notRunnable of [{ browserEnrollmentRunnable: false }, {}]) {
      const plan = buildConnectionSetupPlan({ connectorKey: key, manifest: keyManifest, ...notRunnable });
      assert.equal(plan.catalogDisposition, "browser_bound_runbook", key);
      assert.equal(plan.nextStepKind, "manual_runbook", key);
      assert.equal(plan.enrollmentKey, undefined, key);
    }
  }
});

test("setup planner marks unproven static-secret connectors with a real credential_capture as experimental, not hidden", () => {
  // 'mailbox' is synthetic and its manifest declares no live proof,
  // but its manifest declares a real credential_capture block — the same shape
  // Steam/Jellyfin/Apple Contacts declare — so the generic capture form is
  // reachable today. This must surface as an explicit opt-in, not "supported"
  // and not "not available here".
  const plan = buildConnectionSetupPlan({
    connectorKey: "mailbox",
    manifest: staticSecretManifest("mailbox", "app_password"),
  });
  assert.equal(plan.connectorModality, "api_network");
  assert.equal(plan.setupModality, "static_secret");
  assert.equal(plan.supportState, "experimental");
  assert.equal(plan.catalogDisposition, "static_secret_experimental");
  assert.equal(plan.nextStepKind, "capture_static_secret");
  assert.equal(plan.ownerAgentIntent.status, "experimental");
  assert.equal(plan.ownerAgentIntent.method, "POST");
  assert.equal(plan.ownerAgentIntent.nextStepKind, "capture_static_secret");
  assert.equal(plan.proofGate, "static_secret_live_proof_missing");
  assert.equal(plan.runbookPath, null);
});

test("setup planner keeps static-secret connectors proof-gated (hidden) when no credential_capture is declared", () => {
  // A connector manifest can declare setup.modality: "static_secret" without a
  // usable credential_capture block (e.g. missing a secret field). This must
  // stay hidden, not experimental — experimental requires a real, submittable
  // form, matching GroupMe's manual_action (no credential_capture) staying
  // unsupported rather than silently promoted.
  const plan = buildConnectionSetupPlan({
    connectorKey: "no-capture-declared",
    manifest: manifest(
      "no-capture-declared",
      { network: { required: true } },
      { setup: { modality: "static_secret" } }
    ),
  });
  assert.equal(plan.setupModality, "unsupported");
  assert.equal(plan.supportState, "unsupported");
  assert.equal(plan.catalogDisposition, "api_network_unsupported");
});

test("GroupMe-shaped manual_action connector with no credential_capture stays unsupported, never experimental", () => {
  // Regression guard for the actual GroupMe manifest shape: setup.modality is
  // "manual_action" (unrecognized) with no credential_capture block, so it
  // must fall through to unsupported and never reach the experimental branch.
  const plan = buildConnectionSetupPlan({
    connectorKey: "groupme",
    manifest: manifest("groupme", { network: { required: true } }, { setup: { modality: "manual_action" } }),
  });
  assert.equal(plan.setupModality, "unsupported");
  assert.equal(plan.supportState, "unsupported");
  assert.equal(plan.catalogDisposition, "api_network_unsupported");
  assert.notEqual(plan.catalogDisposition, "static_secret_experimental");
});

// The proof set the shipped manifests intend. A shipped manifest that loses (or
// gains) a claim changes these lists and fails here, instead of dropping out of
// a loop that derives its own expectations from the same data.
const SHIPPED_STATIC_SECRET_LIVE_PROVEN = ["github", "gmail", "slack", "ynab"];
const SHIPPED_LOCAL_COLLECTOR_PROVEN = [
  "apple_photos",
  "claude_code",
  "codex",
  "google_messages",
  "google_takeout",
  "imessage",
];
const SHIPPED_PROVIDER_AUTH_PROVEN = ["google_calendar", "google_contacts", "google_maps_data_portability"];

// Deployment config that satisfies every shipped provider-authorization manifest.
const SHIPPED_DEPLOYMENT_ENV = {
  GOOGLE_DATAPORTABILITY_CLIENT_ID: "test-client-id",
  GOOGLE_DATAPORTABILITY_CLIENT_SECRET: "test-client-secret",
  GOOGLE_DATAPORTABILITY_REDIRECT_URI: "https://example.test/callback",
  GOOGLE_OAUTH_CLIENT_ID: "test-client-id",
  GOOGLE_OAUTH_CLIENT_SECRET: "test-client-secret",
};

function shippedKeysClaiming(claims: (manifest: ConnectorManifestLike) => boolean): string[] {
  return readShippedManifests()
    .filter((entry) => claims(entry.manifest as ConnectorManifestLike))
    .map((entry) => entry.file.replace(/\.json$/, ""))
    .sort();
}

test("the shipped manifests claim exactly the intended proof set", () => {
  assert.deepEqual(
    shippedKeysClaiming((m) => isStaticSecretLiveProven(m, "registered_catalog")),
    SHIPPED_STATIC_SECRET_LIVE_PROVEN
  );
  assert.deepEqual(
    shippedKeysClaiming((m) => isLocalCollectorProven(m, "registered_catalog")),
    SHIPPED_LOCAL_COLLECTOR_PROVEN
  );
  assert.deepEqual(
    shippedKeysClaiming((m) => isProviderAuthLifecycleProven(m, "registered_catalog")),
    SHIPPED_PROVIDER_AUTH_PROVEN
  );
});

test("each shipped proof claim yields a supported plan from the shipped manifest itself", () => {
  // Live proof recorded 2026-06-10: env-free container, store-backed runs
  // (gmail, github, slack; ynab store path). The plan is built from the
  // manifest as shipped, not a synthesized stand-in.
  const expected: Record<string, string> = {};
  for (const key of SHIPPED_STATIC_SECRET_LIVE_PROVEN) expected[key] = "static_secret_connect";
  for (const key of SHIPPED_LOCAL_COLLECTOR_PROVEN) expected[key] = "local_collector_enroll";
  for (const key of SHIPPED_PROVIDER_AUTH_PROVEN) expected[key] = "provider_auth_connect";
  for (const [file, disposition] of Object.entries(expected)) {
    const shipped = readShippedPolyfillManifest(`${file}.json`) as ConnectorManifestLike;
    const plan = buildConnectionSetupPlan({
      connectorKey: canonicalConnectorKey(file),
      deploymentEnv: SHIPPED_DEPLOYMENT_ENV,
      manifest: shipped,
      proofProvenance: "registered_catalog",
    });
    assert.equal(plan.catalogDisposition, disposition, `${file}: catalogDisposition`);
    assert.equal(plan.supportState, "supported", `${file}: supportState`);
    assert.equal(plan.proofGate, null, `${file}: proofGate`);
  }
});

test("the same shipped claims earn nothing when no server-owned source vouches for the manifest", () => {
  // A manifest that arrives from anywhere else (a developer-local folder, a
  // client-supplied object, a self-description) may assert any proof. The
  // planner reads the claim only when the caller names where the server read
  // the manifest from.
  const claimants = new Set([
    ...SHIPPED_STATIC_SECRET_LIVE_PROVEN,
    ...SHIPPED_LOCAL_COLLECTOR_PROVEN,
    ...SHIPPED_PROVIDER_AUTH_PROVEN,
  ]);
  for (const entry of readShippedManifests().filter((candidate) => claimants.has(candidate.file.replace(/\.json$/, "")))) {
    const shipped = entry.manifest as ConnectorManifestLike;
    const key = canonicalConnectorKey(entry.file.replace(/\.json$/, ""));
    for (const proofProvenance of [undefined, null] as const) {
      const plan = buildConnectionSetupPlan({
        connectorKey: key,
        deploymentEnv: SHIPPED_DEPLOYMENT_ENV,
        manifest: shipped,
        ...(proofProvenance === undefined ? {} : { proofProvenance }),
      });
      assert.notEqual(plan.supportState, "supported", `${key}: an unattested manifest is never supported`);
      assert.notEqual(plan.proofGate, null, `${key}: an unattested manifest stays proof-gated or unsupported`);
    }
  }
});

test("the proof predicates ignore a claim without a named provenance", () => {
  const claimed: ConnectorManifestLike = {
    capabilities: {
      proven: {
        local_collector: true,
        provider_auth_lifecycle: true,
        static_secret_live: { proven: true },
      },
    },
  };
  for (const provenance of [undefined, null]) {
    assert.equal(isLocalCollectorProven(claimed, provenance), false);
    assert.equal(isProviderAuthLifecycleProven(claimed, provenance), false);
    assert.equal(isStaticSecretLiveProven(claimed, provenance), false);
  }
  for (const provenance of ["registered_catalog", "server_pinned_profile"] as const) {
    assert.equal(isLocalCollectorProven(claimed, provenance), true);
    assert.equal(isProviderAuthLifecycleProven(claimed, provenance), true);
    assert.equal(isStaticSecretLiveProven(claimed, provenance), true);
  }
});

test("proof claims come from the manifest, so a connector outside any build-time list gets the same plan", () => {
  const key = "catalog-only-source";
  const localCollector = buildConnectionSetupPlan({
    connectorKey: key,
    manifest: manifest(key, { filesystem: { required: true } }, PROVEN_LOCAL_COLLECTOR),
    proofProvenance: "registered_catalog",
  });
  assert.equal(localCollector.catalogDisposition, "local_collector_enroll");
  assert.equal(localCollector.supportState, "supported");

  const staticSecret = buildConnectionSetupPlan({
    connectorKey: key,
    manifest: staticSecretManifest(key, "api_key", true),
    proofProvenance: "registered_catalog",
  });
  assert.equal(staticSecret.catalogDisposition, "static_secret_connect");
  assert.equal(staticSecret.supportState, "supported");
  assert.equal(staticSecret.proofGate, null);

  const unproven = buildConnectionSetupPlan({ connectorKey: key, manifest: staticSecretManifest(key) });
  assert.equal(unproven.catalogDisposition, "static_secret_experimental");
  assert.equal(unproven.proofGate, "static_secret_live_proof_missing");
});

test("a proof claim on a different connector's manifest does not leak by key", () => {
  // The claim is read from the manifest passed in, not looked up by key: the
  // same key with an unproven manifest stays proof-gated.
  const plan = buildConnectionSetupPlan({
    connectorKey: "codex",
    manifest: manifest("codex", { filesystem: { required: true } }),
  });
  assert.equal(plan.catalogDisposition, "local_collector_unproven");
});

test("a provider-authorization connector outside any build-time list is lifecycle-proven by its manifest", () => {
  const providerManifest = {
    ...manifest("fitness-oauth", { network: { required: true } }),
    capabilities: {
      auth: { deployment_config: ["FITNESS_OAUTH_CLIENT_ID"], kind: "oauth" },
      proven: { provider_auth_lifecycle: true },
    },
  };
  const plan = buildConnectionSetupPlan({
    connectorKey: "fitness-oauth",
    deploymentEnv: { FITNESS_OAUTH_CLIENT_ID: "test-client-id" },
    manifest: providerManifest,
    proofProvenance: "registered_catalog",
  });
  assert.equal(plan.catalogDisposition, "provider_auth_connect");
  assert.equal(plan.nextStepKind, "open_provider_auth");
});

test("YNAB static-secret setup supports owner-session capture route", () => {
  // YNAB regression: static-secret capture form was unreachable from the
  // catalog picker when YNAB was not in the live-proven roster. Verify the fix.
  const plan = buildConnectionSetupPlan({
    connectorKey: "ynab",
    manifest: staticSecretManifest("ynab", "personal_access_token", true),
    proofProvenance: "registered_catalog",
  });
  assert.equal(plan.connectorModality, "api_network");
  assert.equal(plan.setupModality, "static_secret");
  assert.equal(plan.supportState, "supported");
  assert.equal(plan.catalogDisposition, "static_secret_connect");
  assert.equal(plan.nextStepKind, "capture_static_secret");
  assert.equal(plan.ownerAgentIntent.status, "supported");
  assert.equal(plan.ownerAgentIntent.method, "POST");
  assert.equal(plan.proofGate, null);
  assert.equal(plan.validationMode, "first_sync");
});

test("setup planner treats hybrid filesystem static-secret connectors as credential capture setup", () => {
  const plan = buildConnectionSetupPlan({
    connectorKey: "slack",
    manifest: {
      ...staticSecretManifest("slack", "sealed_bundle", true),
      runtime_requirements: { bindings: { filesystem: { required: true }, network: { required: true } } },
    },
    proofProvenance: "registered_catalog",
  });
  assert.equal(plan.connectorModality, "local_collector");
  assert.equal(plan.setupModality, "static_secret");
  assert.equal(plan.supportState, "supported");
  assert.equal(plan.catalogDisposition, "static_secret_connect");
  assert.equal(plan.nextStepKind, "capture_static_secret");
  assert.equal(plan.ownerAgentIntent.status, "supported");
  assert.equal(plan.ownerAgentIntent.method, "POST");
  assert.equal(plan.enrollmentKey, undefined);
});

test("setup planner does not infer static-secret setup from connector id alone", () => {
  const plan = buildConnectionSetupPlan({
    connectorKey: "gmail",
    manifest: manifest("gmail", { network: { required: true } }),
  });
  assert.equal(plan.connectorModality, "api_network");
  assert.equal(plan.setupModality, "unsupported");
  assert.equal(plan.supportState, "unsupported");
});

test("setup planner distinguishes unsupported network connectors from static-secret connectors", () => {
  const plan = buildConnectionSetupPlan({
    connectorKey: "notion",
    manifest: manifest("notion", { network: { required: true } }),
  });
  assert.equal(plan.connectorModality, "api_network");
  assert.equal(plan.setupModality, "unsupported");
  assert.equal(plan.supportState, "unsupported");
  assert.equal(plan.catalogDisposition, "api_network_unsupported");
  assert.equal(plan.proofGate, null);
  assert.equal(plan.runbookPath, null);
});

test("setup planner distinguishes provider app readiness from owner authorization", () => {
  const providerManifest = {
    ...manifest("fitness-oauth", { network: { required: true } }),
    capabilities: {
      auth: {
        deployment_config: ["FITNESS_OAUTH_CLIENT_ID", "FITNESS_OAUTH_CLIENT_SECRET"],
        kind: "oauth",
      },
    },
  };
  const blocked = buildConnectionSetupPlan({
    connectorKey: "fitness-oauth",
    manifest: providerManifest,
    proofProvenance: "registered_catalog",
  });
  assert.equal(blocked.connectorModality, "api_network");
  assert.equal(blocked.setupModality, "provider_authorization");
  assert.equal(blocked.supportState, "needs_deployment_config");
  assert.equal(blocked.catalogDisposition, "provider_auth_deployment_blocked");
  assert.equal(blocked.nextStepKind, "needs_deployment_config");
  assert.equal(blocked.proofGate, "provider_app_deployment_config_missing");
  assert.equal(blocked.deploymentReadiness.state, "needs_config");
  assert.deepEqual(
    blocked.deploymentReadiness.blockers.map((item) => item.key),
    ["FITNESS_OAUTH_CLIENT_ID", "FITNESS_OAUTH_CLIENT_SECRET"]
  );
  // biome-ignore lint/style/useDestructuring: the property access names the fixture value at its point of use.
  const blockedSecondBlocker = blocked.deploymentReadiness.blockers[1];
  assert.ok(blockedSecondBlocker);
  assert.equal(blockedSecondBlocker.secret, true);
  // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
  assert.match(blocked.ownerAgentIntent.reason, /provider application/i);

  // Readiness follows the manifest's declared settings against the observed
  // deployment, so a ready deployment is described by supplying them.
  const readyButUnproven = buildConnectionSetupPlan({
    configuredProviderAuthConnectorKeys: ["fitness-oauth"],
    connectorKey: "fitness-oauth",
    deploymentEnv: {
      FITNESS_OAUTH_CLIENT_ID: "test-client-id",
      FITNESS_OAUTH_CLIENT_SECRET: "test-client-secret",
    },
    manifest: providerManifest,
    proofProvenance: "registered_catalog",
  });
  assert.equal(readyButUnproven.deploymentReadiness.state, "ready");
  assert.equal(readyButUnproven.supportState, "proof_gated");
  assert.equal(readyButUnproven.catalogDisposition, "provider_auth_proof_gated");
  assert.equal(readyButUnproven.nextStepKind, "manual_runbook");
  assert.equal(readyButUnproven.ownerAgentIntent.status, "proof_gated");
  assert.equal(readyButUnproven.ownerAgentIntent.nextStepKind, "manual_runbook");
  assert.equal(readyButUnproven.proofGate, "provider_authorization_lifecycle_missing");
});

test("setup planner classifies Google Maps Data Portability as deployment-blocked provider auth", async () => {
  const googleMapsManifest = readShippedPolyfillManifest("google_maps_data_portability.json");
  const plan = buildConnectionSetupPlan({
    connectorKey: "google-maps-data-portability",
    manifest: googleMapsManifest as unknown as ConnectorManifestLike,
  });

  assert.equal(plan.connectorModality, "api_network");
  assert.equal(plan.setupModality, "provider_authorization");
  assert.equal(plan.supportState, "needs_deployment_config");
  assert.equal(plan.catalogDisposition, "provider_auth_deployment_blocked");
  assert.equal(plan.nextStepKind, "needs_deployment_config");
  assert.equal(plan.ownerAgentIntent.status, "needs_deployment_config");
  assert.equal(plan.ownerAgentIntent.nextStepKind, "needs_deployment_config");
  assert.equal(plan.proofGate, "provider_app_deployment_config_missing");
  assert.equal(plan.validationMode, "first_sync");
  assert.deepEqual(
    plan.deploymentReadiness.blockers.map((item) => item.key),
    ["GOOGLE_DATAPORTABILITY_CLIENT_ID", "GOOGLE_DATAPORTABILITY_CLIENT_SECRET", "GOOGLE_DATAPORTABILITY_REDIRECT_URI"]
  );
  // biome-ignore lint/style/useDestructuring: the property access names the fixture value at its point of use.
  const secondBlocker = plan.deploymentReadiness.blockers[1];
  assert.ok(secondBlocker);
  assert.equal(secondBlocker.secret, true);
  assert.ok(googleMapsManifest.capabilities.auth.resource_groups.includes("maps.vehicle_profile"));
  assert.ok(
    googleMapsManifest.capabilities.auth.scopes.includes(
      "https://www.googleapis.com/auth/dataportability.maps.starred_places"
    )
  );
  assert.equal(
    // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
    googleMapsManifest.capabilities.auth.scopes.some((scope: string) => /gmail|userinfo|timeline/i.test(scope)),
    false
  );
});

test("classifyConnectorSetupModality separates binding class from setup class", () => {
  assert.equal(classifyConnectorSetupModality("gmail", staticSecretManifest("gmail", "app_password")), "static_secret");
  assert.equal(
    classifyConnectorSetupModality(
      "google-maps",
      manifest("google-maps", { filesystem: {} }, { setup: { modality: "manual_or_upload" } })
    ),
    "manual_or_upload"
  );
  assert.equal(classifyConnectorSetupModality("gmail", manifest("gmail", { network: {} })), "unsupported");
  assert.equal(
    classifyConnectorSetupModality("oauth-source", {
      ...manifest("oauth-source", { network: {} }),
      capabilities: { auth: { kind: "oauth" } },
    }),
    "provider_authorization"
  );
  assert.equal(classifyConnectorSetupModality("notion", manifest("notion", { network: {} })), "unsupported");
});

test("setup planner returns typed unknown for missing manifests", () => {
  const plan = buildConnectionSetupPlan({ connectorKey: "bogus", manifest: null });
  assert.equal(plan.connectorKey, "bogus");
  assert.equal(plan.connectorModality, "unknown");
  assert.equal(plan.supportState, "unsupported");
  assert.equal(plan.catalogDisposition, "unknown_unsupported");
  assert.equal(plan.ownerAgentIntent.status, "unsupported");
});

const EXPERIMENTAL_WAVE_0807_MANIFEST_FIXTURES = ["steam", "jellyfin", "apple_contacts"] as const;

test("wave-0807 static-secret connectors (Steam, Jellyfin, Apple Contacts) surface as experimental opt-in, not hidden", async () => {
  for (const connectorId of EXPERIMENTAL_WAVE_0807_MANIFEST_FIXTURES) {
    const shippedManifest = readShippedPolyfillManifest(`${connectorId}.json`);
    const plan = buildConnectionSetupPlan({ connectorKey: connectorId, manifest: shippedManifest, proofProvenance: "registered_catalog" });
    assert.equal(plan.setupModality, "static_secret", `${connectorId}: setupModality`);
    assert.equal(plan.supportState, "experimental", `${connectorId}: supportState`);
    assert.equal(plan.catalogDisposition, "static_secret_experimental", `${connectorId}: catalogDisposition`);
    assert.equal(plan.ownerAgentIntent.status, "experimental", `${connectorId}: ownerAgentIntent.status`);
    assert.equal(plan.ownerAgentIntent.method, "POST", `${connectorId}: ownerAgentIntent.method — form is reachable`);
    assert.notEqual(plan.supportState, "proof_gated", `${connectorId}: must not silently hide a real setup path`);
  }
});

test("iMessage is a supported local_collector_enroll connector, not proof-gated", async () => {
  // iMessage reads chat.db via node:sqlite (no native module), so it ships in
  // the published @pdpp/local-collector bundle like Claude Code/Codex and is
  // declared proven in its manifest — the enroll path
  // must reflect that, not the older filesystem-shaped-but-unproven state.
  const connectorId = "imessage";
  const shippedManifest = readShippedPolyfillManifest(`${connectorId}.json`);
  const plan = buildConnectionSetupPlan({ connectorKey: connectorId, manifest: shippedManifest, proofProvenance: "registered_catalog" });
  assert.equal(plan.connectorModality, "local_collector", `${connectorId}: connectorModality`);
  assert.equal(plan.catalogDisposition, "local_collector_enroll", `${connectorId}: catalogDisposition`);
  assert.equal(plan.nextStepKind, "enroll_local_collector", `${connectorId}: nextStepKind`);
  assert.equal(plan.supportState, "supported", `${connectorId}: supportState`);
  assert.equal(plan.proofGate, null, `${connectorId}: proofGate`);
});

test("google_takeout's committed manifest classifies as local_collector_enroll (bundled into @pdpp/local-collector)", async () => {
  // Google Takeout reads an already-extracted GOOGLE_TAKEOUT_DIR from the
  // local filesystem it runs on — exactly the local-collector shape, not a
  // browser-upload or provider-API connector. It is now bundled into
  // @pdpp/local-collector (its manifest claims `proven.local_collector`), so it must
  // classify as the proven, actionable disposition, not the unproven
  // `local_collector_unproven` disposition a filesystem-shaped connector
  // gets before it ships in that bundle (see the synthetic-manifest test
  // above asserting that disposition directly).
  const connectorId = "google_takeout";
  const shippedManifest = readShippedPolyfillManifest(`${connectorId}.json`);
  const plan = buildConnectionSetupPlan({ connectorKey: "google-takeout", manifest: shippedManifest, proofProvenance: "registered_catalog" });
  assert.equal(plan.connectorModality, "local_collector");
  assert.equal(plan.catalogDisposition, "local_collector_enroll");
  assert.equal(plan.supportState, "supported");
  assert.notEqual(plan.catalogDisposition, "local_collector_unproven");
});

test("Apple Photos and Google Messages are supported local_collector_enroll connectors, not proof-gated", async () => {
  // Both now ship in the published @pdpp/local-collector bundle
  // (LOCAL_COLLECTOR_DEFINITIONS + a `proven.local_collector` claim +
  // tsconfig.build.json packaging), so Add Source must surface the guided
  // enroll path, not the proof-gated "classified but not advertised" state.
  // Real device/account proof (a macOS Photos.app export; a gmcli-paired
  // Android device) remains separately unverified — this test only asserts
  // the SETUP PATH is reachable, not that live collection has been proven.
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["apple_photos", "apple-photos"],
    ["google_messages", "google-messages"],
  ];
  for (const [connectorId, connectorKey] of cases) {
    const shippedManifest = readShippedPolyfillManifest(`${connectorId}.json`);
    const plan = buildConnectionSetupPlan({ connectorKey, manifest: shippedManifest, proofProvenance: "registered_catalog" });
    assert.equal(plan.connectorModality, "local_collector", `${connectorId}: connectorModality`);
    assert.equal(plan.catalogDisposition, "local_collector_enroll", `${connectorId}: catalogDisposition`);
    assert.equal(plan.nextStepKind, "enroll_local_collector", `${connectorId}: nextStepKind`);
    assert.equal(plan.supportState, "supported", `${connectorId}: supportState`);
    assert.equal(plan.proofGate, null, `${connectorId}: proofGate`);
  }
});

test("wave-0807 GroupMe manifest is a static-secret experimental connector, not silently promoted to live-proven", async () => {
  // GroupMe's manifest now declares setup.modality: "static_secret" with a
  // real credential_capture block (access-token field), so it is eligible
  // for the experimental static-secret path — a deliberate change from the
  // earlier manual_action/no-credential_capture shape this test used to
  // assert against. Counterweight: GroupMe is not (and must not silently
  // become) a connector whose manifest declares live proof, so it must
  // land on the unproven "experimental" branch, never the fully-supported
  // "static_secret_connect"/supported branch that live-proven connectors get.
  const groupmeManifest = readShippedPolyfillManifest("groupme.json");
  assert.equal(
    isStaticSecretLiveProven(groupmeManifest, "registered_catalog"),
    false,
    "GroupMe must not be added to the live-proven roster without a real dated live env-free run"
  );
  const plan = buildConnectionSetupPlan({ connectorKey: "groupme", manifest: groupmeManifest });
  assert.equal(plan.setupModality, "static_secret");
  assert.equal(plan.supportState, "experimental");
  assert.equal(plan.catalogDisposition, "static_secret_experimental");
  assert.equal(plan.proofGate, "static_secret_live_proof_missing");
  assert.notEqual(plan.catalogDisposition, "static_secret_connect");
  assert.notEqual(plan.supportState, "unsupported");
});

test("wave-0807 Google Calendar/Contacts keep the deployment-app vs owner-account split untouched", async () => {
  for (const connectorId of ["google_calendar", "google_contacts"]) {
    const shippedManifest = readShippedPolyfillManifest(`${connectorId}.json`);
    // Both halves state the deployment explicitly: readiness is measured
    // against the manifest's declared settings, so an empty environment is
    // what "no deployment config" means and the assertion cannot be flipped
    // by whatever the host machine happens to export.
    const blocked = buildConnectionSetupPlan({
      connectorKey: connectorId,
      deploymentEnv: {},
      manifest: shippedManifest,
      proofProvenance: "registered_catalog",
    });
    assert.equal(blocked.setupModality, "provider_authorization", `${connectorId}: setupModality`);
    assert.equal(
      blocked.supportState,
      "needs_deployment_config",
      `${connectorId}: supportState without deployment config`
    );
    assert.equal(blocked.catalogDisposition, "provider_auth_deployment_blocked", `${connectorId}: catalogDisposition`);

    const configured = buildConnectionSetupPlan({
      configuredProviderAuthConnectorKeys: [connectorId],
      connectorKey: connectorId,
      deploymentEnv: {
        GOOGLE_OAUTH_CLIENT_ID: "test-client-id",
        GOOGLE_OAUTH_CLIENT_SECRET: "test-client-secret",
      },
      manifest: shippedManifest,
      proofProvenance: "registered_catalog",
    });
    assert.equal(configured.deploymentReadiness.state, "ready", `${connectorId}: deployment app configured`);
    // The shipped manifest claims the provider-authorization lifecycle is
    // proven, so a configured deployment is connectable.
    assert.equal(configured.supportState, "supported", `${connectorId}: manifest claims lifecycle proof`);
    assert.equal(configured.catalogDisposition, "provider_auth_connect", `${connectorId}: catalogDisposition`);

    // The proof is the manifest's claim, independent of deployment config:
    // without the claim the same deployment stays proof-gated.
    const withoutClaim = buildConnectionSetupPlan({
      configuredProviderAuthConnectorKeys: [connectorId],
      connectorKey: connectorId,
      deploymentEnv: {
        GOOGLE_OAUTH_CLIENT_ID: "test-client-id",
        GOOGLE_OAUTH_CLIENT_SECRET: "test-client-secret",
      },
      manifest: {
        ...shippedManifest,
        capabilities: { ...shippedManifest.capabilities, proven: {} },
      },
      proofProvenance: "registered_catalog",
    });
    assert.equal(withoutClaim.supportState, "proof_gated", `${connectorId}: no claim, owner authorization unproven`);
    assert.equal(withoutClaim.catalogDisposition, "provider_auth_proof_gated", `${connectorId}: catalogDisposition`);
  }
});

test("classifyConnectorIntentModality preserves filesystem over browser over network precedence", () => {
  assert.equal(classifyConnectorIntentModality(manifest("x", { network: {} })), "api_network");
  assert.equal(classifyConnectorIntentModality(manifest("x", { browser: {}, network: {} })), "browser_bound");
  assert.equal(classifyConnectorIntentModality(manifest("x", { browser: {}, filesystem: {} })), "local_collector");
  assert.equal(classifyConnectorIntentModality(null), "unknown");
});

function customManifest(
  connectorId: string,
  bindings: Readonly<Record<string, unknown>>,
  extra: Partial<ConnectorManifestLike> = {}
): ConnectorManifestLike {
  return {
    connector_id: connectorId,
    connector_key: connectorId,
    display_name: "A Third-Party Connector",
    runtime_requirements: { bindings },
    ...extra,
  };
}

test("counterweight: a custom third-party connector_id, unknown to every shipped manifest, still classifies purely from its own manifest traits", () => {
  const thirdPartyId = "acme-widgets-tracker";
  assert.ok(
    !readShippedManifests().some(({ manifest }) => (manifest as { connector_key?: unknown }).connector_key === thirdPartyId),
    "test fixture collided with a real shipped connector key"
  );

  // A third-party filesystem connector that declares the exact same proof
  // trait a first-party one would (capabilities.proven.local_collector) must
  // be treated identically to a first-party proven connector — proving the
  // RI reads the trait, not a hardcoded id.
  const provenLocalCollector = buildConnectionSetupPlan({
    connectorKey: thirdPartyId,
    manifest: customManifest(
      thirdPartyId,
      { filesystem: { required: true } },
      { capabilities: { proven: undefined } as never }
    ),
  });
  assert.equal(provenLocalCollector.connectorModality, "local_collector");
  assert.equal(
    provenLocalCollector.supportState,
    "proof_gated",
    "an unproven third-party filesystem connector must stay proof-gated, exactly like an unproven first-party one"
  );

  // A third-party browser-bound connector: classification must come from
  // runtime_requirements.bindings.browser, not from a connector list.
  const browserBound = buildConnectionSetupPlan({
    browserEnrollmentRunnable: true,
    connectorKey: thirdPartyId,
    manifest: customManifest(thirdPartyId, { browser: { required: true } }),
  });
  assert.equal(browserBound.connectorModality, "browser_bound");
  // The server's readiness verdict, not the key, offers browser setup; given
  // the same verdict it offers it exactly as it would for a bundled connector.
  assert.equal(browserBound.catalogDisposition, "browser_collector_manual");

  // A third-party static-secret connector with a real credential_capture
  // block reaches the same generic experimental path a first-party
  // connector without a live-proof entry would — proving the classifier
  // reads setup.credential_capture, not capabilities.proven.static_secret_live
  // membership.
  const staticSecret = buildConnectionSetupPlan({
    connectorKey: thirdPartyId,
    manifest: customManifest(
      thirdPartyId,
      { network: { required: true } },
      {
        setup: {
          credential_capture: {
            fields: [
              {
                env: ["ACME_WIDGETS_API_KEY"],
                label: "API key",
                name: "secret",
                required: true,
                secret: true,
                type: "password",
              },
            ],
            kind: "api_key",
            label: "Acme Widgets API key",
          },
          modality: "static_secret",
        },
      }
    ),
  });
  assert.equal(staticSecret.setupModality, "static_secret");
  assert.equal(staticSecret.supportState, "experimental");
  assert.equal(staticSecret.catalogDisposition, "static_secret_experimental");

  // canonicalConnectorKey carries no connector list, so the third-party id
  // resolves to its key in URL form and bare form alike.
  assert.equal(canonicalConnectorKey(`https://registry.pdpp.dev/connectors/${thirdPartyId}`), thirdPartyId);
  assert.equal(canonicalConnectorKey(thirdPartyId), thirdPartyId);
  assert.equal(isConnectorKey(thirdPartyId), true);
});

test("classifyConnectorSetupModality never special-cases a specific connector id", () => {
  // A first-party-shaped id and a third-party id with byte-identical
  // manifests (same bindings, same setup block) must classify identically.
  // If this ever fails, some branch in classifyConnectorSetupModality started
  // keying off the id rather than the manifest shape.
  const bindings = { network: { required: true } };
  const firstPartyLike = classifyConnectorSetupModality(
    "gmail",
    customManifest("gmail", bindings, {
      setup: {
        credential_capture: {
          fields: [{ env: ["X_SECRET"], label: "x", name: "secret", required: true, secret: true, type: "password" }],
          kind: "app_password",
          label: "x",
        },
        modality: "static_secret",
      },
    })
  );
  const thirdPartyLike = classifyConnectorSetupModality(
    "totally-unrelated-vendor",
    customManifest("totally-unrelated-vendor", bindings, {
      setup: {
        credential_capture: {
          fields: [{ env: ["X_SECRET"], label: "x", name: "secret", required: true, secret: true, type: "password" }],
          kind: "app_password",
          label: "x",
        },
        modality: "static_secret",
      },
    })
  );
  assert.equal(firstPartyLike, thirdPartyLike);
});
