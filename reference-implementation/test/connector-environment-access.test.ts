// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import {
  appSettingsGroup,
  asksForForeignSettings,
  permittedLocalPathVariable,
  permittedSignInVariable,
  SETTINGS_BINDING_KEY,
  settingsToSave,
  signInAddresses,
  usableSavedSettings,
} from "../server/connector-environment-access.ts";
import { LOCAL_PATH_ENVIRONMENT_OWNERS, SIGN_IN_ENVIRONMENT_OWNERS } from "../server/connector-environment-owners.ts";
import { canonicalConnectorKeyFromManifest } from "../server/connector-key.ts";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (value && typeof value === "object" ? (value as Json) : {});
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(object) : []);
const shipped = readShippedManifests().map(({ manifest }) => manifest as Json);
const authOf = (manifest: Json): Json => object(object(manifest.capabilities).auth);

test("the list of sign-in variables is what the shipped manifests ask for, no more and no less", () => {
  const asked = shipped.flatMap((manifest) =>
    list(authOf(manifest).deployment_config)
      .filter((entry) => entry.env_alias)
      .map((entry) =>
        JSON.stringify([
          canonicalConnectorKeyFromManifest(manifest),
          appSettingsGroup(manifest),
          signInAddresses(manifest),
          entry.logical_key,
          entry.env_alias,
        ])
      )
  );
  const listed = SIGN_IN_ENVIRONMENT_OWNERS.flatMap((owner) =>
    Object.entries(owner.settings).map(([setting, variable]) =>
      JSON.stringify([
        owner.connectorKey,
        owner.identityGroup,
        { authorizationUrl: owner.authorizationUrl, tokenUrl: owner.tokenUrl },
        setting,
        variable,
      ])
    )
  );
  assert.ok(asked.length > 0);
  assert.deepEqual(listed.sort(), asked.sort());
});

test("the list of local path variables is what the shipped manifests ask for, no more and no less", () => {
  const asked: Record<string, string[]> = {};
  for (const manifest of shipped) {
    const needs = object(manifest.runtime_requirements);
    const paths = object(needs.local_paths);
    const names = [
      paths.home_env_override,
      ...list(paths.paths).map((entry) => entry.env_override),
      ...list(needs.external_tools).map((tool) => object(tool.detect).executable_env_override),
    ].filter((name): name is string => typeof name === "string");
    if (names.length > 0) {
      asked[canonicalConnectorKeyFromManifest(manifest) ?? ""] = names.sort();
    }
  }
  const listed = Object.fromEntries(Object.entries(LOCAL_PATH_ENVIRONMENT_OWNERS).map(([key, names]) => [key, [...names].sort()]));
  assert.deepEqual(listed, asked);
});

const [OWNER] = SIGN_IN_ENVIRONMENT_OWNERS;
assert.ok(OWNER);
const variable = OWNER.settings.client_id ?? "";

function manifest(changes: { auth?: Json; key?: string } = {}): Json {
  return {
    capabilities: {
      auth: {
        authorization_url: OWNER?.authorizationUrl,
        deployment_config: [{ env_alias: variable, logical_key: "client_id" }],
        provider_identity_group: OWNER?.identityGroup,
        token_url: OWNER?.tokenUrl,
        ...changes.auth,
      },
    },
    connector_key: changes.key ?? OWNER?.connectorKey,
  };
}

test("a variable is given only for the listed connector, both addresses and the setting", () => {
  assert.equal(permittedSignInVariable(manifest(), "client_id", variable), variable);
  for (const [name, refused] of [
    ["another key", permittedSignInVariable(manifest({ key: "calendar-copy" }), "client_id", variable)],
    ["another authorization address", permittedSignInVariable(manifest({ auth: { authorization_url: `${OWNER.authorizationUrl}/` } }), "client_id", variable)],
    ["another token address", permittedSignInVariable(manifest({ auth: { token_url: "https://elsewhere.example/token" } }), "client_id", variable)],
    ["no token address", permittedSignInVariable(manifest({ auth: { token_url: undefined } }), "client_id", variable)],
    ["another setting", permittedSignInVariable(manifest(), "client_secret", variable)],
    ["another variable", permittedSignInVariable(manifest(), "client_id", "HOME")],
    ["a setting every object has", permittedSignInVariable(manifest(), "constructor", variable)],
  ] as const) {
    assert.equal(refused, null, name);
  }
  assert.equal(permittedLocalPathVariable("codex", "CODEX_HOME"), true);
  assert.equal(permittedLocalPathVariable("claude-code", "CODEX_HOME"), false);
  assert.equal(permittedLocalPathVariable("constructor", "name"), false);
  assert.equal(permittedLocalPathVariable(null, "CODEX_HOME"), false);
});

test("a definition that asks for another sign-in's settings is recognised", () => {
  assert.equal(asksForForeignSettings(manifest()), false);
  assert.equal(asksForForeignSettings(manifest({ key: "calendar-copy" })), false, "the same sign-in may share them");
  assert.equal(asksForForeignSettings(manifest({ auth: { token_url: "https://elsewhere.example/token" }, key: "x" })), true);
  assert.equal(asksForForeignSettings(manifest({ auth: { provider_identity_group: "dataconnect-notifications" } })), true);
  assert.equal(asksForForeignSettings(manifest({ auth: { deployment_config: [], token_url: "https://elsewhere.example/t" } })), false);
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
