// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The Settings-page journey for a provider-authorization connector:
 *
 *   save the Google sign-in details (client id + secret) once through the
 *   Console-facing POST /_ref/provider-app-config route -> GET
 *   /v1/owner/connector-templates must stop reporting those details as
 *   missing. The template listing feeds the Console's data-source catalog,
 *   so a "needs_config" setup plan here is what keeps telling the owner
 *   their saved Google details are absent.
 *
 * The process environment carries no GOOGLE_* values, so the only way the
 * plan can read "ready" is the same DB-first resolver the provider-auth
 * initiate route already uses (resolveProviderAuthDeploymentEnv).
 */

import assert from "node:assert/strict";
import test from "node:test";
import { startServer as startServerUntyped } from "../server/index.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { installReleasesForServer } from "./helpers/installed-collection-profiles.ts";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

// Provider-app-config values are sealed at rest through this operator-held key.
process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY ??= "test saved-provider-app-config credential encryption key";

const OWNER_SUBJECT_ID = "owner_local";
// Local development owner session with no password set: the empty cookie
// header is the open session, exactly as the other owner-session tests use it.
const OPEN_SESSION_COOKIE = "";

interface JsonResult {
  body: unknown;
  status: number;
}

async function fetchJson(url: string | URL, opts: RequestInit = {}): Promise<JsonResult> {
  const resp = await fetch(url, opts);
  const text = await resp.text();
  return { body: text ? JSON.parse(text) : null, status: resp.status };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function readShippedPolyfillManifest(file: string): Record<string, unknown> {
  const entry = readShippedManifests().find((candidate) => candidate.file === file);
  if (!entry) {
    throw new Error(`no polyfill manifest found for ${file}`);
  }
  return entry.manifest as Record<string, unknown>;
}

async function issueOwnerToken(asUrl: string): Promise<string> {
  const device = asRecord(
    (
      await fetchJson(`${asUrl}/oauth/device_authorization`, {
        body: new URLSearchParams({ client_id: "cli_longview" }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      })
    ).body
  );
  await fetch(`${asUrl}/device/approve`, {
    body: new URLSearchParams({ subject_id: OWNER_SUBJECT_ID, user_code: String(device.user_code) }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  const tok = asRecord(
    (
      await fetchJson(`${asUrl}/oauth/token`, {
        body: new URLSearchParams({
          client_id: "cli_longview",
          device_code: String(device.device_code),
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      })
    ).body
  );
  assert.ok(tok.access_token, "device exchange should issue an owner token");
  return String(tok.access_token);
}

function googleCalendarRow(body: unknown): Record<string, unknown> {
  const { data } = asRecord(body);
  const row = Array.isArray(data) ? data.find((item) => asRecord(item).connector_key === "google-calendar") : undefined;
  assert.ok(row, "expected a google-calendar connector template row");
  return asRecord(row);
}

function setupPlan(row: Record<string, unknown>): Record<string, unknown> {
  const plan = asRecord(row.setup_plan);
  return asRecord(plan.deployment_readiness);
}

test("connector templates use the Google sign-in details saved in Settings, not process env alone", async () => {
  const leaked = Object.keys(process.env).filter((key) => key.startsWith("GOOGLE_"));
  assert.deepEqual(leaked, [], `no GOOGLE_* env vars may be set: found ${leaked.join(", ")}`);
  const postgresUrl = configuredPostgresTestUrl;
  if (process.env.PDPP_TEST_PROFILE === "postgres") {
    assert.ok(postgresUrl, "PostgreSQL test profile requires a dedicated database");
  }

  const manifest = readShippedPolyfillManifest("google_calendar.json");
  // The app settings page offers the settings of installed connectors, so the calendar connector is installed,
  // then registered as the installer does.
  const uninstall = await installReleasesForServer([manifest]);
  const server = await startServerUntyped({
    asPort: 0,
    autoEnrollEligibleSchedules: false,
    dbPath: ":memory:",
    ...(process.env.PDPP_TEST_PROFILE === "postgres" && postgresUrl
      ? { databaseUrl: postgresUrl, storageBackend: "postgres" as const }
      : {}),
    ownerAuthPassword: "",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;

  try {
    const registered = await fetch(`${asUrl}/connectors`, {
      body: JSON.stringify(manifest),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(registered.status, 201, `register google-calendar failed: ${await registered.text()}`);

    const ownerToken = await issueOwnerToken(asUrl);
    const templatesUrl = `${rsUrl}/v1/owner/connector-templates`;
    const bearerHeaders = { Authorization: `Bearer ${ownerToken}` };

    // Before saving, the template's setup plan names the missing Google details.
    const before = await fetchJson(templatesUrl, { headers: bearerHeaders });
    assert.equal(before.status, 200, JSON.stringify(before.body));
    const beforeReadiness = setupPlan(googleCalendarRow(before.body));
    assert.equal(beforeReadiness.state, "needs_config");
    assert.deepEqual(
      (beforeReadiness.blockers as { key: string }[]).map((blocker) => blocker.key),
      ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET"]
    );

    // Save the Google sign-in details the way the Settings page does.
    const configure = await fetchJson(`${asUrl}/_ref/provider-app-config`, {
      body: JSON.stringify({
        identity_group: "shared-google-oauth-app",
        values: { client_id: "console-configured-client-id", client_secret: "console-configured-client-secret" },
      }),
      headers: { "Content-Type": "application/json", Cookie: OPEN_SESSION_COOKIE },
      method: "POST",
    });
    assert.equal(configure.status, 200, JSON.stringify(configure.body));

    // After saving, the setup plan no longer reports those details missing.
    const after = await fetchJson(templatesUrl, { headers: bearerHeaders });
    assert.equal(after.status, 200, JSON.stringify(after.body));
    const afterReadiness = setupPlan(googleCalendarRow(after.body));
    assert.equal(afterReadiness.state, "ready", JSON.stringify(afterReadiness));
    assert.deepEqual(afterReadiness.blockers, []);
  } finally {
    await closeTestServer(server);
    uninstall();
  }
});
