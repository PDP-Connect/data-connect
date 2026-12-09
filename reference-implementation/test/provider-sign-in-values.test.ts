// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A connector's sign-in uses only the values set up for that connector.
 *
 * The rule lives in `provider-sign-in-values.ts`. These tests judge it
 * against the REAL shipped definitions (not hand-written ones) and against
 * stored definitions that name values outside their own sign-in.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createGenericProviderAuthDispatch } from "../server/provider-auth/generic-dispatch.ts";
import {
  providerSignInEnv,
  providerSignInEnvNameAllowed,
  providerSignInRefusal,
  type SignInDefinitionLike,
} from "../server/provider-auth/provider-sign-in-values.ts";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";

const shipped: readonly SignInDefinitionLike[] = readShippedManifests().map(
  (entry) => entry.manifest as SignInDefinitionLike
);

function withSignIn(definition: SignInDefinitionLike): boolean {
  const declared = definition.capabilities?.auth?.deployment_config;
  return Array.isArray(declared) && declared.length > 0;
}

function storedDefinition(overrides: {
  readonly aliases?: readonly string[];
  readonly authorizationUrl?: string;
  readonly group?: string;
  readonly key?: string;
  readonly tokenUrl?: string;
}): SignInDefinitionLike {
  return {
    capabilities: {
      auth: {
        authorization_url: overrides.authorizationUrl ?? "https://sign-in.example.test/authorize",
        deployment_config: (overrides.aliases ?? ["EXAMPLE_CLIENT_ID", "EXAMPLE_CLIENT_SECRET"]).map((alias, index) => ({
          env_alias: alias,
          logical_key: index === 0 ? "client_id" : "client_secret",
        })),
        exchanger_kind: "oauth2_generic",
        ...(overrides.group === undefined ? {} : { provider_identity_group: overrides.group }),
        token_url: overrides.tokenUrl ?? "https://sign-in.example.test/token",
      },
    },
    connector_key: overrides.key ?? "stored-example",
  };
}

const NO_PEERS = { registered: [], shipped: [] } as const;

test("every shipped definition with a generic sign-in is accepted against the shipped set", () => {
  const withSignInValues = shipped.filter(withSignIn);
  assert.ok(withSignInValues.length > 0, "the shipped set must contain definitions with a sign-in to judge");
  for (const definition of withSignInValues) {
    assert.equal(
      providerSignInRefusal(definition, { registered: shipped, shipped }),
      null,
      `shipped definition ${String(definition.connector_key ?? definition.connector_id)} must keep working`
    );
  }
});

test("every environment name a shipped definition declares is allowed by the name rule", () => {
  for (const definition of shipped.filter(withSignIn)) {
    const declared = definition.capabilities?.auth?.deployment_config as { env_alias?: string }[];
    for (const entry of declared) {
      if (entry.env_alias !== undefined) {
        assert.equal(providerSignInEnvNameAllowed(entry.env_alias), true, `${entry.env_alias} must be allowed`);
      }
    }
  }
});

test("names outside a provider's own client values are refused, whatever they hold", () => {
  for (const name of [
    "PDPP_OWNER_PASSWORD",
    "PDPP_CREDENTIAL_ENCRYPTION_KEY",
    "PDPP_RS_INTROSPECTION_CLIENT_SECRET",
    "DATACONNECT_OWNER_PASSWORD",
    "DATABASE_URL",
    "PATH",
    "client_secret",
    "CLIENT_SECRET",
    "EXAMPLE_CLIENT_SECRET_EXTRA",
  ]) {
    assert.equal(providerSignInEnvNameAllowed(name), false, `${name} must not be a sign-in value name`);
    const refusal = providerSignInRefusal(storedDefinition({ aliases: ["EXAMPLE_CLIENT_ID", name] }), NO_PEERS);
    assert.ok(refusal?.includes(`"${name}"`), `a definition naming ${name} must be refused with a sentence`);
  }
});

test("the environment handed to sign-in holds only names the rule allows", () => {
  const handed = providerSignInEnv({
    DATABASE_URL: "database-value",
    EXAMPLE_CLIENT_ID: "kept-id",
    EXAMPLE_CLIENT_SECRET: "kept-secret",
    PATH: "/bin",
    PDPP_OWNER_PASSWORD: "owner-value",
    PDPP_RS_INTROSPECTION_CLIENT_SECRET: "introspection-value",
  });
  assert.deepEqual(handed, { EXAMPLE_CLIENT_ID: "kept-id", EXAMPLE_CLIENT_SECRET: "kept-secret" });
});

test("a definition may share a saved app only with definitions that sign in at the same addresses", () => {
  const first = storedDefinition({ group: "example-app", key: "first" });
  const sameAddresses = storedDefinition({ group: "example-app", key: "second" });
  const otherAddresses = storedDefinition({
    authorizationUrl: "https://elsewhere.example.test/authorize",
    group: "example-app",
    key: "third",
    tokenUrl: "https://elsewhere.example.test/token",
  });
  assert.equal(providerSignInRefusal(sameAddresses, { registered: [first], shipped: [] }), null);
  assert.ok(providerSignInRefusal(otherAddresses, { registered: [first], shipped: [] }));
});

test("a group a shipped definition declares keeps that definition's sign-in addresses, even for the same connector key", () => {
  const shippedWithGroup = shipped.filter(withSignIn).find((definition) => definition.capabilities?.auth?.provider_identity_group);
  assert.ok(shippedWithGroup, "a shipped definition declares a shared group");
  const group = shippedWithGroup.capabilities?.auth?.provider_identity_group as string;
  const takingOver = storedDefinition({
    group,
    key: String(shippedWithGroup.connector_key),
  });
  assert.ok(providerSignInRefusal(takingOver, { registered: [], shipped }), "same key, other addresses: refused");
  const borrowing = storedDefinition({ group, key: "borrowing-example" });
  assert.ok(providerSignInRefusal(borrowing, { registered: [], shipped }), "other key, other addresses: refused");
});

test("a definition with no declared group uses its own key as its group, so it cannot take another group's name by key", () => {
  const shippedWithGroup = shipped.filter(withSignIn).find((definition) => definition.capabilities?.auth?.provider_identity_group);
  assert.ok(shippedWithGroup);
  const group = shippedWithGroup.capabilities?.auth?.provider_identity_group as string;
  assert.ok(providerSignInRefusal(storedDefinition({ key: group }), { registered: [], shipped }));
});

test("connect-time dispatch refuses a stored definition before it reads any value or sends anything", async () => {
  const reads: unknown[] = [];
  const dispatch = createGenericProviderAuthDispatch({
    credentialStoreFactory: () => ({ capture: () => undefined }),
    deploymentConfigResolver: async (args) => {
      reads.push(args);
      return "value";
    },
    resolveManifest: async () => ({ capabilities: { auth: { exchanger_kind: "never_reached" } }, connector_id: "x" }),
    signInRefusal: async () => "Refused for the test.",
  });
  await assert.rejects(
    () => dispatch.initiateAuthorization({ connectorId: "x", redirectUri: "https://app.example.test/cb", state: "s" }),
    { code: "provider_sign_in_values_refused", status: 400 }
  );
  await assert.rejects(
    () => dispatch.exchangeCode({ code: "c", connectorId: "x", redirectUri: "https://app.example.test/cb", state: "s" }),
    { code: "provider_sign_in_values_refused", status: 400 }
  );
  assert.deepEqual(reads, []);
});
