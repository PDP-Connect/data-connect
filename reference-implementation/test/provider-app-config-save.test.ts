// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The owner's app settings page, from the server's side: entering values again, and seeing where they go. */

import assert from "node:assert/strict";
import test from "node:test";

import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { installReleasesForServer, reinstallReleasesForServer } from "./helpers/installed-collection-profiles.ts";
import { saveAppSettingsThroughRoute } from "./helpers/saved-app-settings.ts";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";

process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = "test app settings key one";

type Json = Record<string, unknown>;
interface Group {
  logical_keys: { configured: boolean; logical_key: string; unreadable: boolean }[];
  sign_in_host: string | null;
  sign_in_version: string | null;
}

function calendar(changes: Json = {}): Json {
  const shipped = readShippedManifests().find(({ file }) => file === "google_calendar.json")?.manifest;
  assert.ok(shipped);
  const manifest = structuredClone(shipped) as Json;
  Object.assign((manifest.capabilities as { auth: Json }).auth, changes);
  return manifest;
}

/** The installer registers each release it installs; the same is done here. */
async function register(asUrl: string, manifest: Json): Promise<void> {
  const response = await fetch(`${asUrl}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.ok([200, 201, 409].includes(response.status), await response.text());
}

async function withCalendar(manifest: Json, run: (asUrl: string) => Promise<void>): Promise<void> {
  const uninstall = await installReleasesForServer([manifest]);
  const server = await startServer({
    asPort: 0,
    autoEnrollEligibleSchedules: false,
    dbPath: ":memory:",
    ownerAuthPassword: "",
    ownerAuthSubjectId: "owner_local",
    quiet: true,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
  });
  try {
    const asUrl = `http://localhost:${server.asPort}`;
    await register(asUrl, manifest);
    await run(asUrl);
  } finally {
    await Promise.all([server.asServer, server.rsServer].map((one) => new Promise((resolve) => one.close(resolve))));
    closeDb();
    uninstall();
  }
}

async function read(asUrl: string, group: string): Promise<Group> {
  const response = await fetch(`${asUrl}/_ref/provider-app-config?identity_group=${group}`);
  assert.equal(response.status, 200);
  return (await response.json()) as Group;
}

const states = (group: Group) => group.logical_keys.map((key) => [key.logical_key, key.configured, key.unreadable]);
const OWN_GROUP = { provider_identity_group: "calendar-own-app", token_url: "https://one.example/token" };

for (const [name, changes, group] of [
  ["a group that connectors share", {}, "shared-google-oauth-app"],
  ["a connector's own group", OWN_GROUP, "calendar-own-app"],
] as const) {
  test(`values that can no longer be opened are shown as such and can be entered again: ${name}`, async (t) => {
    t.after(() => {
      process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = "test app settings key one";
    });
    await withCalendar(calendar(changes), async (asUrl) => {
      assert.equal((await saveAppSettingsThroughRoute(asUrl, group, { client_id: "a", client_secret: "b" })).status, 200);
      assert.deepEqual(states(await read(asUrl, group)), [["client_id", true, false], ["client_secret", true, false]]);

      process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = "test app settings key two";
      assert.deepEqual(states(await read(asUrl, group)), [["client_id", false, true], ["client_secret", false, true]]);
      const part = await saveAppSettingsThroughRoute(asUrl, group, { client_id: "a" });
      assert.equal(part.status, 400, "both are needed again");
      const again = await saveAppSettingsThroughRoute(asUrl, group, { client_id: "c", client_secret: "d" });
      assert.equal(again.status, 200, await again.text());
      assert.deepEqual(states(await read(asUrl, group)), [["client_id", true, false], ["client_secret", true, false]]);
    });
  });
}

test("a save for another address than the form showed is refused, and the new host is shown", async () => {
  await withCalendar(calendar(OWN_GROUP), async (asUrl) => {
    const group = "calendar-own-app";
    const shown = await read(asUrl, group);
    assert.equal(shown.sign_in_host, "one.example");
    const save = (version: string | null | undefined) =>
      fetch(`${asUrl}/_ref/provider-app-config`, {
        body: JSON.stringify({ identity_group: group, sign_in_version: version, values: { client_id: "a", client_secret: "b" } }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
    const refused = async (version: string | null | undefined) => {
      const response = await save(version);
      assert.equal(response.status, 409);
      assert.equal(((await response.json()) as { error: { code: string } }).error.code, "provider_app_config_address_changed");
      assert.ok(states(await read(asUrl, group)).every(([, configured]) => configured === false), "nothing was saved");
    };
    await refused(undefined);

    const moved = calendar({ ...OWN_GROUP, token_url: "https://two.example/token" });
    moved.version = "99.0.0";
    await reinstallReleasesForServer([moved]);
    await register(asUrl, moved);
    await refused(shown.sign_in_version);
    const part = await fetch(`${asUrl}/_ref/provider-app-config`, {
      body: JSON.stringify({ identity_group: group, sign_in_version: shown.sign_in_version, values: { client_secret: "b" } }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(part.status, 409, "the changed address is said before a missing value");

    const now = await read(asUrl, group);
    assert.equal(now.sign_in_host, "two.example");
    assert.equal((await save(now.sign_in_version)).status, 200);
  });
});
