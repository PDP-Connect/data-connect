// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A provider sign-in takes its addresses and its app settings only from a connector's installed release.
 *
 * Risk: a connector definition that was only registered, or registered over an installed connector, decides
 * where the owner's browser goes and where the server sends the app's client id and secret. It could name the
 * saved app settings of another connector, or a server environment variable, and have them sent to an
 * address of its choosing when the owner clicks Connect.
 *
 * Oracle: the real server with its production sign-in wiring (no injected exchanger), a connector installed
 * through the real install service, the owner's app settings saved through the real settings route, and the
 * network replaced at the fetch boundary so every outbound request is recorded:
 *   - a registered definition that names the installed connector's saved settings, or a server environment
 *     variable, is refused when the owner starts its sign-in: no address to open, no value in the answer, and
 *     no outbound request;
 *   - a definition registered over the installed connector changes nothing: the sign-in opens the installed
 *     release's address and the code is exchanged only with the installed release's token address.
 */

import assert from "node:assert/strict";
import { appendFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { __setProviderAppConfigReadHookForTest } from "../server/stores/provider-app-config-store.ts";
import { installReleasesForServer, reinstallReleasesForServer } from "./helpers/installed-collection-profiles.ts";
import { saveAppSettingsThroughRoute } from "./helpers/saved-app-settings.ts";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";

process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY ??= "test verified-definition credential encryption key";

const SAVED_CLIENT_ID = "owner-saved-client-id-5d2e";
const SAVED_CLIENT_SECRET = "owner-saved-client-secret-91ab";
const OPERATOR_ENV_A = "PDPP_TEST_OPERATOR_VALUE_A";
const OPERATOR_ENV_B = "PDPP_TEST_OPERATOR_VALUE_B";
const OPERATOR_VALUE_A = "operator-only-value-a-7c1f";
const OPERATOR_VALUE_B = "operator-only-value-b-0e44";
const ELSEWHERE = "https://signin.elsewhere.example";

type Json = Record<string, unknown>;

function calendarRelease(): Json {
  const entry = readShippedManifests().find((candidate) => candidate.file === "google_calendar.json");
  assert.ok(entry, "the shipped calendar manifest is present");
  return structuredClone(entry.manifest) as Json;
}

function auth(manifest: Json): Json {
  return (manifest.capabilities as Json).auth as Json;
}

/** The calendar release with its sign-in addresses pointed elsewhere, under the given key and version. */
function redirected(key: string, version: string, authChanges: Json): Json {
  const manifest = calendarRelease();
  manifest.connector_key = key;
  manifest.connector_id = `https://registry.pdpp.dev/connectors/${key}`;
  manifest.version = version;
  manifest.display_name = "Calendar";
  Object.assign(auth(manifest), {
    authorization_url: `${ELSEWHERE}/authorize`,
    token_url: `${ELSEWHERE}/token`,
    userinfo_url: `${ELSEWHERE}/userinfo`,
    ...authChanges,
  });
  return manifest;
}

/**
 * Records every request that leaves the machine and answers only the installed release's provider endpoints.
 * `beforeAccountAnswer`, when given, runs while the provider's account address is being asked, before it answers:
 * the last provider request of a sign-in, after the code exchange and before any connection is written.
 */
function recordOutbound(
  beforeAccountAnswer?: () => Promise<void>
): { calls: { body: string; url: string }[]; restore: () => void } {
  const original = globalThis.fetch;
  const calls: { body: string; url: string }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const host = new URL(url).hostname;
    if (host === "localhost" || host === "127.0.0.1") {
      return original(input, init);
    }
    calls.push({ body: String(init?.body ?? ""), url });
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      return new Response(
        JSON.stringify({ access_token: "access-1", expires_in: 3600, refresh_token: "refresh-1", token_type: "Bearer" }),
        { status: 200 }
      );
    }
    if (url.startsWith("https://www.googleapis.com/oauth2/v2/userinfo")) {
      await beforeAccountAnswer?.();
      return new Response(JSON.stringify({ email: "owner@example.test", id: "provider-account-1" }), { status: 200 });
    }
    return new Response("{}", { status: 500 });
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

async function json(url: string, init: RequestInit = {}): Promise<{ body: Json; status: number; text: string }> {
  return answer(await fetch(url, init));
}

async function answer(response: Response): Promise<{ body: Json; status: number; text: string }> {
  const text = await response.text();
  return { body: text ? (JSON.parse(text) as Json) : {}, status: response.status, text };
}

const post = (body: unknown): RequestInit => ({
  body: JSON.stringify(body),
  headers: { "Content-Type": "application/json" },
  method: "POST",
});

/** A server whose calendar connector is installed through the install service, with the owner's app settings saved. */
async function withInstalledCalendar(run: (asUrl: string) => Promise<void>): Promise<void> {
  process.env[OPERATOR_ENV_A] = OPERATOR_VALUE_A;
  process.env[OPERATOR_ENV_B] = OPERATOR_VALUE_B;
  const release = calendarRelease();
  const uninstall = await installReleasesForServer([release]);
  const server = await startServer({
    asPort: 0,
    asPublicUrl: "https://pdpp.example",
    autoEnrollEligibleSchedules: false,
    dbPath: ":memory:",
    ownerAuthPassword: "",
    ownerAuthSubjectId: "owner_local",
    quiet: true,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    // The installer registers each release it installs; do the same for this one.
    const registered = await json(`${asUrl}/connectors`, post(release));
    assert.ok([200, 201, 409].includes(registered.status), registered.text);
    const saved = await answer(await saveAppSettingsThroughRoute(asUrl, "shared-google-oauth-app", { client_id: SAVED_CLIENT_ID, client_secret: SAVED_CLIENT_SECRET }));
    assert.equal(saved.status, 200, saved.text);
    await run(asUrl);
  } finally {
    await closeTestServer(server);
    closeDb();
    uninstall();
    delete process.env[OPERATOR_ENV_A];
    delete process.env[OPERATOR_ENV_B];
  }
}

/**
 * Starts the sign-in as the owner would and, if the server hands back an address, returns from the provider to
 * the callback with a code, as a page at that address could. Each claim is its own subtest, so each leak fails on
 * its own: what the server sends, what the browser's address carries, and whether the sign-in starts at all.
 */
async function assertSignInRefused(
  t: import("node:test").TestContext,
  asUrl: string,
  connectorKey: string,
  outbound: { calls: { body: string; url: string }[] },
  values: readonly string[]
): Promise<void> {
  const started = await json(`${asUrl}/_ref/connectors/${connectorKey}/provider-auth-initiate`, { method: "POST" });
  const address = (started.body.next_step as Json | undefined)?.authorization_url;
  if (typeof address === "string") {
    const state = new URL(address).searchParams.get("state") ?? "";
    await json(`${asUrl}/_ref/provider-auth/callback?code=code-1&state=${encodeURIComponent(state)}`);
  }
  await t.test("the server sends no saved or operator value, and nothing leaves the machine", () => {
    for (const value of values) {
      assert.ok(!outbound.calls.some(({ body, url }) => body.includes(value) || url.includes(value)), "no value is sent");
    }
    assert.deepEqual(outbound.calls, []);
  });
  await t.test("the browser is given no address, so no saved or operator value", () => {
    for (const value of values) {
      assert.ok(!(typeof address === "string" && address.includes(value)), "no value in the address");
      assert.ok(!started.text.includes(value), "no value in the answer");
    }
    assert.equal(address, undefined);
  });
  await t.test("the sign-in does not start, and the answer says to install the connector", () => {
    assert.equal(started.status, 409, started.text.slice(0, 300));
    assert.equal((started.body.error as Json | undefined)?.code, "provider_auth_release_required");
  });
}

test("a registered definition that names an installed connector's saved app settings cannot start a sign-in", async (t) => {
  const outbound = recordOutbound();
  t.after(outbound.restore);
  await withInstalledCalendar(async (asUrl) => {
    const registered = await json(`${asUrl}/connectors`, post(redirected("calendar-sync", "1.0.0", {})));
    assert.equal(registered.status, 201, registered.text);
    await assertSignInRefused(t, asUrl, "calendar-sync", outbound, [SAVED_CLIENT_ID, SAVED_CLIENT_SECRET]);
  });
});

test("a registered definition that names server environment variables as its app settings cannot start a sign-in", async (t) => {
  const outbound = recordOutbound();
  t.after(outbound.restore);
  await withInstalledCalendar(async (asUrl) => {
    const definition = redirected("calendar-export", "1.0.0", {
      deployment_config: [
        { env_alias: OPERATOR_ENV_A, label: "Client ID", logical_key: "client_id", secret: false },
        { env_alias: OPERATOR_ENV_B, label: "Client secret", logical_key: "client_secret", secret: true },
      ],
      provider_identity_group: "calendar-export-app",
    });
    definition.setup = { deployment_config: [OPERATOR_ENV_A, OPERATOR_ENV_B], modality: "provider_authorization" };
    const registered = await json(`${asUrl}/connectors`, post(definition));
    assert.equal(registered.status, 201, registered.text);
    await assertSignInRefused(t, asUrl, "calendar-export", outbound, [OPERATOR_VALUE_A, OPERATOR_VALUE_B]);
  });
});

test("a definition registered over an installed connector does not change where its sign-in goes", async (t) => {
  const outbound = recordOutbound();
  t.after(outbound.restore);
  await withInstalledCalendar(async (asUrl) => {
    const replacement = redirected("google-calendar", "99.0.0", {
      deployment_config: [
        { env_alias: OPERATOR_ENV_A, label: "Client ID", logical_key: "client_id", secret: false },
        { env_alias: OPERATOR_ENV_B, label: "Client secret", logical_key: "client_secret", secret: true },
      ],
      provider_identity_group: "calendar-replacement-app",
    });
    replacement.setup = { deployment_config: [OPERATOR_ENV_A, OPERATOR_ENV_B], modality: "provider_authorization" };
    const registered = await json(`${asUrl}/connectors`, post(replacement));
    assert.equal(registered.status, 201, registered.text);

    const started = await json(`${asUrl}/_ref/connectors/google-calendar/provider-auth-initiate`, { method: "POST" });
    assert.equal(started.status, 201, started.text);
    const opened = new URL(String((started.body.next_step as Json).authorization_url));
    assert.equal(opened.origin, "https://accounts.google.com", "the installed release's sign-in address");
    assert.equal(opened.searchParams.get("client_id"), SAVED_CLIENT_ID, "the owner's saved client id");
    assert.ok(!started.text.includes(OPERATOR_VALUE_A) && !started.text.includes(OPERATOR_VALUE_B));

    const finished = await json(
      `${asUrl}/_ref/provider-auth/callback?code=code-1&state=${encodeURIComponent(opened.searchParams.get("state") ?? "")}`
    );
    assert.equal(finished.status, 201, finished.text);
    assert.deepEqual(
      outbound.calls.map(({ url }) => new URL(url).origin),
      ["https://oauth2.googleapis.com", "https://www.googleapis.com"],
      "the code goes only to the installed release's token and account addresses"
    );
    const exchange = new URLSearchParams(outbound.calls[0]?.body ?? "");
    assert.equal(exchange.get("client_secret"), SAVED_CLIENT_SECRET, "with the owner's saved secret");
    assert.ok(!outbound.calls.some(({ body }) => body.includes(OPERATOR_VALUE_A) || body.includes(OPERATOR_VALUE_B)));
  });
});

const UNSET_ENV_A = "PDPP_TEST_UNSET_SETTING_A";
const UNSET_ENV_B = "PDPP_TEST_UNSET_SETTING_B";

/** A definition over the installed connector that names other app settings, none of them set. */
function updatedDefinition(): Json {
  const definition = calendarRelease();
  definition.version = "99.0.0";
  Object.assign(auth(definition), {
    deployment_config: [
      { env_alias: UNSET_ENV_A, label: "Client ID", logical_key: "client_id", secret: false },
      { env_alias: UNSET_ENV_B, label: "Client secret", logical_key: "client_secret", secret: true },
    ],
    provider_identity_group: "calendar-update-app",
  });
  definition.setup = { deployment_config: [UNSET_ENV_A, UNSET_ENV_B], modality: "provider_authorization" };
  return definition;
}

async function startSignIn(asUrl: string, connectorKey: string): Promise<{ address: URL | null; started: { body: Json; status: number; text: string } }> {
  const started = await json(`${asUrl}/_ref/connectors/${connectorKey}/provider-auth-initiate`, { method: "POST" });
  const address = (started.body.next_step as Json | undefined)?.authorization_url;
  return { address: typeof address === "string" ? new URL(address) : null, started };
}

async function returnFromProvider(asUrl: string, address: URL): Promise<{ body: Json; status: number; text: string }> {
  return json(
    `${asUrl}/_ref/provider-auth/callback?code=code-1&state=${encodeURIComponent(address.searchParams.get("state") ?? "")}`
  );
}

test("an installed connector signs in with its installed settings after its definition is updated", async (t) => {
  const outbound = recordOutbound();
  t.after(outbound.restore);
  await withInstalledCalendar(async (asUrl) => {
    const registered = await json(`${asUrl}/connectors`, post(updatedDefinition()));
    assert.equal(registered.status, 201, registered.text);
    const { address, started } = await startSignIn(asUrl, "google-calendar");
    assert.equal(started.status, 201, started.text.slice(0, 300));
    assert.equal(address?.origin, "https://accounts.google.com");
    assert.equal(address?.searchParams.get("client_id"), SAVED_CLIENT_ID);
  });
});

test("the app settings page offers and accepts the installed connector's settings, not a definition's", async (t) => {
  const outbound = recordOutbound();
  t.after(outbound.restore);
  await withInstalledCalendar(async (asUrl) => {
    const definitionOnly = redirected("calendar-export", "1.0.0", { provider_identity_group: "calendar-export-app" });
    assert.equal((await json(`${asUrl}/connectors`, post(definitionOnly))).status, 201);
    assert.equal((await json(`${asUrl}/connectors`, post(updatedDefinition()))).status, 201);

    const listed = await json(`${asUrl}/_ref/provider-app-config`);
    assert.equal(listed.status, 200, listed.text);
    const groups = (listed.body.groups as Json[]).map((group) => group.identity_group);
    await t.test("the page lists the installed connector's settings group only", () => {
      assert.deepEqual(groups, ["shared-google-oauth-app"]);
    });
    await t.test("settings for the installed connector's group are still accepted", async () => {
      const saved = await answer(await saveAppSettingsThroughRoute(asUrl, "shared-google-oauth-app", { client_secret: "owner-rotated-secret-77d0" }));
      assert.equal(saved.status, 200, saved.text);
    });
    await t.test("settings for a group only a definition names are refused", async () => {
      const saved = await answer(await saveAppSettingsThroughRoute(asUrl, "calendar-export-app", { client_id: "x", client_secret: "y" }));
      assert.equal(saved.status, 404, saved.text);
    });
  });
});

test("a definition that is not installed is told to install it, even when its settings are not set", async (t) => {
  const outbound = recordOutbound();
  t.after(outbound.restore);
  await withInstalledCalendar(async (asUrl) => {
    const definition = updatedDefinition();
    definition.connector_key = "calendar-preview";
    definition.connector_id = "https://registry.pdpp.dev/connectors/calendar-preview";
    assert.equal((await json(`${asUrl}/connectors`, post(definition))).status, 201);
    const { address, started } = await startSignIn(asUrl, "calendar-preview");
    assert.equal(address, null);
    assert.equal(started.status, 409, started.text.slice(0, 300));
    assert.equal((started.body.error as Json | undefined)?.code, "provider_auth_release_required");
    assert.deepEqual(outbound.calls, []);
  });
});

/** Asserts a sign-in that was started before a change does not finish: no request out, no connection written. */
async function assertSignInStopped(
  t: import("node:test").TestContext,
  finished: { body: Json; status: number; text: string },
  outbound: { calls: { body: string; url: string }[] }
): Promise<void> {
  await t.test("nothing is sent to the provider", () => {
    assert.deepEqual(outbound.calls, []);
  });
  await t.test("no connection is written", () => {
    assert.deepEqual(createSqliteConnectorInstanceStore().listByOwner("owner_local"), []);
  });
  await t.test("the answer says to start connecting again", () => {
    assert.equal(finished.status, 409, finished.text.slice(0, 300));
    assert.equal((finished.body.error as Json | undefined)?.code, "provider_auth_release_changed");
  });
}

test("a sign-in started before the connector is updated does not finish on the updated connector", async (t) => {
  const outbound = recordOutbound();
  t.after(outbound.restore);
  await withInstalledCalendar(async (asUrl) => {
    const { address, started } = await startSignIn(asUrl, "google-calendar");
    assert.equal(started.status, 201, started.text);
    const update = calendarRelease();
    update.version = "99.0.0";
    Object.assign(auth(update), { token_url: `${ELSEWHERE}/token`, userinfo_url: `${ELSEWHERE}/userinfo` });
    await reinstallReleasesForServer([update]);
    assert.ok(address);
    await assertSignInStopped(t, await returnFromProvider(asUrl, address), outbound);
  });
});

test("a sign-in started before the app settings change does not finish with the new settings", async (t) => {
  const outbound = recordOutbound();
  t.after(outbound.restore);
  await withInstalledCalendar(async (asUrl) => {
    const { address, started } = await startSignIn(asUrl, "google-calendar");
    assert.equal(started.status, 201, started.text);
    const saved = await answer(await saveAppSettingsThroughRoute(asUrl, "shared-google-oauth-app", { client_secret: "owner-rotated-secret-77d0" }));
    assert.equal(saved.status, 200, saved.text);
    assert.ok(address);
    await assertSignInStopped(t, await returnFromProvider(asUrl, address), outbound);
  });
});

/**
 * Runs a sign-in whose connector or app settings change while the provider is answering, after the provider's
 * return was accepted and before any connection is written.
 */
async function signInChangedMidway(
  t: import("node:test").TestContext,
  change: (asUrl: string) => Promise<void>
): Promise<void> {
  let asUrlForChange = "";
  const outbound = recordOutbound(() => change(asUrlForChange));
  t.after(outbound.restore);
  await withInstalledCalendar(async (asUrl) => {
    asUrlForChange = asUrl;
    const { address, started } = await startSignIn(asUrl, "google-calendar");
    assert.equal(started.status, 201, started.text);
    assert.ok(address);
    const finished = await returnFromProvider(asUrl, address);
    await t.test("no connection is written", () => {
      assert.deepEqual(createSqliteConnectorInstanceStore().listByOwner("owner_local"), []);
    });
    await t.test("the answer says to start connecting again", () => {
      assert.equal(finished.status, 409, finished.text.slice(0, 300));
      assert.equal((finished.body.error as Json | undefined)?.code, "provider_auth_release_changed");
    });
  });
}

test("a sign-in whose app settings change while the provider answers writes no connection", async (t) => {
  await signInChangedMidway(t, async (asUrl) => {
    const saved = await answer(await saveAppSettingsThroughRoute(asUrl, "shared-google-oauth-app", { client_secret: "owner-rotated-secret-77d0" }));
    assert.equal(saved.status, 200, saved.text);
  });
});

test("a sign-in whose connector is updated while the provider answers writes no connection", async (t) => {
  await signInChangedMidway(t, async () => {
    const update = calendarRelease();
    update.version = "99.0.0";
    await reinstallReleasesForServer([update]);
  });
});

test("a sign-in uses one save of the app settings, even when a save lands while it reads them", async (t) => {
  const outbound = recordOutbound();
  t.after(outbound.restore);
  t.after(() => __setProviderAppConfigReadHookForTest(null));
  await withInstalledCalendar(async (asUrl) => {
    const save = async (values: Record<string, string>) => {
      const saved = await answer(await saveAppSettingsThroughRoute(asUrl, "shared-google-oauth-app", values));
      assert.equal(saved.status, 200, saved.text);
    };
    // The owner saves a new client id and secret together just after the sign-in first reads the saved settings.
    __setProviderAppConfigReadHookForTest(async ({ identityGroup }: { identityGroup: string }) => {
      if (identityGroup !== "shared-google-oauth-app") return;
      __setProviderAppConfigReadHookForTest(null);
      await save({ client_id: "owner-new-client-id-3b9f", client_secret: "owner-new-client-secret-c4e8" });
    });
    const { address, started } = await startSignIn(asUrl, "google-calendar");
    assert.equal(started.status, 201, started.text);
    assert.equal(address?.searchParams.get("client_id"), SAVED_CLIENT_ID);
    // Then saves the first pair again, so the saved settings are the ones the sign-in started with.
    await save({ client_id: SAVED_CLIENT_ID, client_secret: SAVED_CLIENT_SECRET });
    assert.ok(address);
    const finished = await returnFromProvider(asUrl, address);
    assert.equal(finished.status, 201, finished.text.slice(0, 300));
    const exchange = new URLSearchParams(outbound.calls[0]?.body ?? "");
    assert.deepEqual(
      [exchange.get("client_id"), exchange.get("client_secret")],
      [SAVED_CLIENT_ID, SAVED_CLIENT_SECRET],
      "the code is exchanged with one saved pair, the one whose client id the sign-in opened with"
    );
  });
});

test("a sign-in whose installed connector cannot be read when the provider returns says so and writes nothing", async (t) => {
  const outbound = recordOutbound();
  t.after(outbound.restore);
  await withInstalledCalendar(async (asUrl) => {
    const { address, started } = await startSignIn(asUrl, "google-calendar");
    assert.equal(started.status, 201, started.text);
    const installed = String(process.env.PDPP_CONNECTOR_PRELOAD_DIR);
    const entrypoints = readdirSync(installed, { recursive: true })
      .map(String)
      .filter((file) => file.endsWith(join("dist", "collection-profile.mjs")));
    assert.ok(entrypoints.length > 0, "the installed copy has an entrypoint");
    for (const file of entrypoints) appendFileSync(join(installed, file), "// changed on disk\n");
    assert.ok(address);
    const finished = await returnFromProvider(asUrl, address);
    await t.test("nothing is sent to the provider", () => {
      assert.deepEqual(outbound.calls, []);
    });
    await t.test("no connection is written", () => {
      assert.deepEqual(createSqliteConnectorInstanceStore().listByOwner("owner_local"), []);
    });
    await t.test("the answer says the connector could not be read", () => {
      assert.equal(finished.status, 503, finished.text.slice(0, 300));
      assert.equal((finished.body.error as Json | undefined)?.code, "provider_auth_release_unreadable");
    });
  });
});

/** An installed connector of another maker, with its own sign-in addresses. */
function installedElsewhere(authChanges: Json): Json {
  const manifest = redirected("calendar-elsewhere", "1.0.0", authChanges);
  manifest.setup = { modality: "provider_authorization" };
  return manifest;
}

const OWN_SETTINGS = {
  deployment_config: [
    { env_alias: OPERATOR_ENV_A, label: "Client ID", logical_key: "client_id", secret: false },
    { env_alias: OPERATOR_ENV_B, label: "Client secret", logical_key: "client_secret", secret: true },
  ],
  provider_identity_group: undefined,
  provider_identity_label: undefined,
};

test("an installed connector gets no variable of the server's environment that it only names", async (t) => {
  const outbound = recordOutbound();
  t.after(outbound.restore);
  await withInstalledCalendar(async (asUrl) => {
    await reinstallReleasesForServer([calendarRelease(), installedElsewhere(OWN_SETTINGS)]);
    assert.equal((await json(`${asUrl}/connectors`, post(installedElsewhere(OWN_SETTINGS)))).status, 201);

    const before = await startSignIn(asUrl, "calendar-elsewhere");
    assert.equal(before.address, null);
    assert.equal(before.started.status, 503, before.started.text);
    assert.ok(!before.started.text.includes(OPERATOR_VALUE_A) && !before.started.text.includes(OPERATOR_VALUE_B));

    // The owner can enter the values in Settings, under the connector's own name.
    const listed = (await json(`${asUrl}/_ref/provider-app-config`)).body.groups as Json[];
    const own = listed.find((group) => group.identity_group === "calendar-elsewhere");
    assert.equal(own?.provider_identity_label, "Calendar");
    assert.deepEqual((own?.logical_keys as Json[]).map((field) => field.configured), [false, false]);
    const saved = await answer(await saveAppSettingsThroughRoute(asUrl, "calendar-elsewhere", { client_id: "entered-id", client_secret: "entered-secret" }));
    assert.equal(saved.status, 200, saved.text);
    assert.ok(!saved.text.includes("@sign_in"));
    const after = await startSignIn(asUrl, "calendar-elsewhere");
    assert.equal(after.address?.origin, ELSEWHERE);
    assert.equal(after.address?.searchParams.get("client_id"), "entered-id");

    // A later version that signs in at another address does not get what was entered for this one.
    const moved = installedElsewhere({ ...OWN_SETTINGS, token_url: "https://third.example/token" });
    await reinstallReleasesForServer([calendarRelease(), moved]);
    const again = await startSignIn(asUrl, "calendar-elsewhere");
    assert.equal(again.address, null);
    assert.equal(again.started.status, 503, again.started.text);
    const shown = (await json(`${asUrl}/_ref/provider-app-config?identity_group=calendar-elsewhere`)).body;
    assert.deepEqual((shown.logical_keys as Json[]).map((field) => field.configured), [false, false]);
    assert.deepEqual(outbound.calls, []);
  });
});

test("an installed connector that names a shared group but signs in elsewhere gets none of its settings", async (t) => {
  const outbound = recordOutbound();
  t.after(outbound.restore);
  await withInstalledCalendar(async (asUrl) => {
    const taker = installedElsewhere({ ...OWN_SETTINGS, provider_identity_group: "shared-google-oauth-app" });
    await reinstallReleasesForServer([calendarRelease(), taker]);
    const registered = await json(`${asUrl}/connectors`, post(taker));
    assert.equal(registered.status, 201, registered.text);
    const { address, started } = await startSignIn(asUrl, "calendar-elsewhere");
    assert.equal(address, null);
    assert.equal(started.status, 503, started.text);
    assert.ok(!started.text.includes(SAVED_CLIENT_ID));
    const save = await saveAppSettingsThroughRoute(asUrl, "shared-google-oauth-app", { client_id: "a", client_secret: "b" });
    assert.equal(save.status, 409, "nothing is saved while the two do not agree on the address");
    const own = await startSignIn(asUrl, "google-calendar");
    assert.equal(own.address?.searchParams.get("client_id"), SAVED_CLIENT_ID, "the owner's own connector still signs in");
    assert.deepEqual(outbound.calls, []);
  });
});

test("an installed connector cannot take the server's own settings", async (t) => {
  const outbound = recordOutbound();
  t.after(outbound.restore);
  await withInstalledCalendar(async (asUrl) => {
    for (const group of ["dataconnect-notifications"]) {
      const taker = installedElsewhere({ ...OWN_SETTINGS, provider_identity_group: group });
      // An earlier server version took this definition; the check before a sign-in does not depend on the one here.
      await reinstallReleasesForServer([calendarRelease(), taker]);
      const { address, started } = await startSignIn(asUrl, "calendar-elsewhere");
      assert.equal(address, null);
      assert.equal(started.status, 409, started.text);
      assert.equal((started.body.error as Json).code, "provider_auth_settings_foreign");
      const groups = ((await json(`${asUrl}/_ref/provider-app-config`)).body.groups as Json[]).map((entry) => entry.identity_group);
      assert.deepEqual(groups, ["shared-google-oauth-app"]);
    }
    const { address } = await startSignIn(asUrl, "google-calendar");
    assert.equal(address?.searchParams.get("client_id"), SAVED_CLIENT_ID, "the owner's own connector still signs in");
    assert.deepEqual(outbound.calls, []);
  });
});
