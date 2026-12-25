// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// "Sync again" turns a removed data source back on. Removing it deleted its saved sign-in, so the person must land
// where the sign-in is asked, for each way of signing in.

import assert from "node:assert/strict";
import test, { mock } from "node:test";

let setupKind: string | null = null;
// What the list says about the source, and what turning it on was asked.
let listed: Record<string, unknown> | "unreadable" | null = null;
let signInPage = true;
let turnedOn = 0;
mock.module("next/cache", { namedExports: { revalidatePath() {} } });
mock.module("next/navigation", { namedExports: { redirect(href: string) { throw new Error(`redirect:${href}`); } } });
mock.module("../../lib/dashboard-access.ts", { namedExports: { requireDashboardAccess: async () => {} } });
mock.module("../../lib/ref-client.ts", { namedExports: {
  getConnectionSetupStatus: async (connectionId: string) => {
    if (setupKind === null) throw new Error("unreadable");
    return { connection_id: connectionId, connector_id: "northwind", setup_kind: setupKind, status: "active" };
  },
  listConnectorSummaries: async () => {
    if (listed === "unreadable") throw new Error("the list could not be read");
    return { data: listed ? [{ connection_id: "cin_1", connector_id: "northwind", ...listed }] : [] };
  },
} });
let catalogFails = false;
mock.module("../../lib/rs-client.ts", { namedExports: { listConnectorManifests: async () => { if (catalogFails) throw new Error("the catalog could not be read"); return []; }, listOwnerConnectorTemplates: async () => [] } });
mock.module("../../lib/connection-catalog.ts", { namedExports: { buildOwnerConnectorCatalog: () => [] } });
mock.module("../../lib/source-status-words.ts", { namedExports: {
  signInReturns: (source: { sign_in_returns_to_this_connection?: boolean; source_binding_kind?: string }) =>
    source.sign_in_returns_to_this_connection ?? source.source_binding_kind !== "provider_auth_account",
} });
mock.module("../../connect/provider-auth/[connectorId]/provider-auth-support.ts", { namedExports: { supportsProviderAuth: () => signInPage } });
const names = ["cancelRun", "deleteConnection", "deleteConnectionSchedule", "deleteConnectorSchedule", "pauseConnection", "pauseConnectionSchedule", "pauseConnectorSchedule", "purgeConnectionBrowserProfile", "reactivateConnection", "resetConnectionState", "resumeConnection", "resumeConnectionSchedule", "resumeConnectorSchedule", "revokeConnection", "runConnectionNow", "runConnectorNow", "saveConnectionSchedule", "saveConnectorSchedule", "setConnectionDisplayName"];
mock.module("../../lib/operator-runs.ts", { namedExports: Object.fromEntries(names.map((name) => [name, async () => { if (name === "reactivateConnection") turnedOn += 1; return { status: "reactivated" }; }])) });

async function destination(kind: string | null): Promise<string> {
  setupKind = kind;
  const { reactivateConnectionAction } = await import("./actions.ts");
  const form = new FormData();
  form.set("connection_id", "cin_1");
  try {
    await reactivateConnectionAction(form);
  } catch (error) {
    return (error as Error).message.replace("redirect:", "");
  }
  return assert.fail("the action must redirect");
}

test("a password or key sign-in goes to the form that replaces it, on the same connection", async () => {
  assert.equal(await destination("static_secret"), "/connect/static-secret/northwind?connection_id=cin_1");
});

test("a browser sign-in goes to the repair page for the same connection", async () => {
  assert.match(await destination("browser_session"), /^\/connect\/browser-session\/northwind\?[^/]*=cin_1$/);
});

test("a source with nothing to sign in to goes to its own page", async () => {
  for (const kind of ["manual_upload", "unknown"]) {
    assert.match(await destination(kind), /^\/data-sources\/cin_1\?message=/);
  }
});

test("when the set-up cannot be read, the person lands on the source's page", async () => {
  const href = await destination(null);
  assert.match(href, /^\/data-sources\/cin_1\?message=/);
  assert.equal(new URL(href, "http://x").searchParams.get("message"), "This data source is back.");
});

const provider = { source_binding_kind: "provider_auth_account" };

async function providerDestination(source: Record<string, unknown> | "unreadable", pageUsable = true) {
  listed = source;
  signInPage = pageUsable;
  turnedOn = 0;
  try {
    return { href: await destination("unknown"), turnedOn };
  } finally {
    listed = null;
  }
}

test("a provider sign-in that returns to this source goes to the sign-in page, and nothing is turned on before it is finished", async () => {
  assert.deepEqual(await providerDestination({ ...provider, sign_in_returns_to_this_connection: true }), { href: "/connect/provider-auth/northwind", turnedOn: 0 });
});

test("where the sign-in page cannot be used, the add page says why, and the source stays removed", async () => {
  assert.deepEqual(await providerDestination({ ...provider, sign_in_returns_to_this_connection: true }, false), { href: "/data-sources/add?source_q=northwind", turnedOn: 0 });
});

test("a source a new sign-in would not return to is never turned on", async () => {
  for (const source of [{ ...provider, sign_in_returns_to_this_connection: false }, provider]) {
    const { href, turnedOn: count } = await providerDestination(source);
    assert.match(href, /^\/data-sources\/cin_1#/);
    assert.equal(count, 0);
  }
});

test("when the list cannot be read, nothing is turned on", async () => {
  const { href, turnedOn: count } = await providerDestination("unreadable");
  assert.match(href, /^\/sources\?|^\/data-sources\?/);
  assert.equal(count, 0);
});

test("when the catalog cannot be read, the person is told on the list and nothing is turned on", async () => {
  catalogFails = true;
  try {
    const { href, turnedOn: count } = await providerDestination({ ...provider, sign_in_returns_to_this_connection: true });
    assert.match(href, /^\/sources\?|^\/data-sources\?/);
    assert.equal(count, 0);
  } finally {
    catalogFails = false;
  }
});
