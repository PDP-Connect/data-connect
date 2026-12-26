// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import {
  appSettingsGroup,
  asksForForeignSettings,
  SETTINGS_BINDING_KEY,
  settingsToSave,
  usableSavedSettings,
} from "../server/connector-environment-access.ts";

function manifest(group: string, settings: readonly string[] = ["client_id"]): Record<string, unknown> {
  return {
    capabilities: {
      auth: {
        authorization_url: "https://a.example/authorize",
        deployment_config: settings,
        provider_identity_group: group,
        token_url: "https://a.example/token",
      },
    },
    connector_key: "acme",
  };
}

test("a definition that asks for the server's own settings is recognised", () => {
  assert.equal(asksForForeignSettings(manifest("dataconnect-notifications")), true);
  assert.equal(asksForForeignSettings(manifest("dataconnect-notifications", [])), false, "it asks for nothing");
  assert.equal(asksForForeignSettings(manifest("acme-app")), false);
  assert.equal(appSettingsGroup(manifest("")), "acme");
});

test("saved settings are read only at the addresses they were saved for", () => {
  const here = { authorizationUrl: "https://a.example/authorize", tokenUrl: "https://a.example/token" };
  const there = { ...here, tokenUrl: "https://b.example/token" };
  const save = (addresses: typeof here, saved: ReadonlyMap<string, string>, values: Record<string, string>) =>
    new Map([...saved, ...Object.entries(settingsToSave("acme", addresses, saved, values))]);

  const first = save(here, new Map(), { id: "id-1", secret: "secret-1" });
  assert.deepEqual([...usableSavedSettings("acme", here, first)], [["id", "id-1"], ["secret", "secret-1"]]);
  assert.equal(usableSavedSettings("acme", there, first).size, 0);
  assert.equal(usableSavedSettings("acme", null, first).size, 0);

  const rotated = save(here, first, { secret: "secret-2" });
  assert.deepEqual([...usableSavedSettings("acme", here, rotated)], [["id", "id-1"], ["secret", "secret-2"]]);

  // Entered again for the new address: what is left of the old sign-in stays unread.
  const moved = save(there, rotated, { id: "id-3" });
  assert.deepEqual([...usableSavedSettings("acme", there, moved)], [["id", "id-3"]]);
  assert.equal(usableSavedSettings("acme", here, moved).size, 0);

  for (const binding of ["", "null", "[]", "{", "{}"]) {
    assert.equal(usableSavedSettings("acme", here, new Map([["id", "x"], [SETTINGS_BINDING_KEY, binding]])).size, 0);
  }
  assert.equal(usableSavedSettings("acme", here, new Map([["id", "x"]])).size, 0, "a value with no address is entered again");
  assert.equal(usableSavedSettings("dataconnect-notifications", here, new Map([["private_key", "x"]])).size, 0);
});
