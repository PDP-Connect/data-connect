// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A standard Docker install needs no step by the owner: docker-compose.yml lets each shipped connector read every
 * variable for local files or a helper program that the file itself sets.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { composeConnectorChildEnvironment, connectorEnvironmentPolicyFromEnv } from "../runtime/connector-child-environment.ts";
import { canonicalConnectorKeyFromManifest } from "../server/connector-key.ts";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";

const COMPOSE = readFileSync(new URL("../../docker-compose.yml", import.meta.url), "utf8");
const DEFAULT = "PDPP_CONNECTOR_ENVIRONMENT_POLICY_DEFAULT";
const DEFAULT_POLICY = new RegExp(`^ {6}${DEFAULT}: >-\\n((?: {8}.*\\n)+)`, "m").exec(COMPOSE)?.[1];

interface Needs {
  external_tools?: { detect?: { executable_env_override?: string } }[];
  local_paths?: { home_env_override?: string; paths?: { env_override?: string }[] };
}

test("docker-compose.yml allows each connector the local path variables that it sets, and no other variable", () => {
  assert.ok(DEFAULT_POLICY, "the file has a default policy");
  const { approvedBindings } = connectorEnvironmentPolicyFromEnv({
    [DEFAULT]: DEFAULT_POLICY,
    PDPP_CONNECTOR_ENVIRONMENT_POLICY: "",
  });
  const expected: string[] = [];
  for (const { manifest } of readShippedManifests()) {
    const connectorId = canonicalConnectorKeyFromManifest(manifest) ?? "";
    const needs = ((manifest as { runtime_requirements?: Needs }).runtime_requirements ?? {}) as Needs;
    const asked = [
      needs.local_paths?.home_env_override,
      ...(needs.local_paths?.paths ?? []).map((path) => path.env_override),
      ...(needs.external_tools ?? []).map((tool) => tool.detect?.executable_env_override),
    ];
    for (const key of asked) {
      if (!(key && new RegExp(`^ {6}${key}: `, "m").test(COMPOSE))) {
        continue;
      }
      expected.push(`${connectorId} ${key}`);
      const env = composeConnectorChildEnvironment({
        approvedBindings,
        connectorId,
        explicitRunEnv: {},
        installedConnectorKeys: [],
        manifest,
        sourceEnv: { [key]: "/fixture" },
      });
      assert.equal(env[key], "/fixture", `${connectorId} reads ${key}`);
    }
  }
  assert.ok(expected.length > 0);
  assert.deepEqual(approvedBindings.map((binding) => `${binding.connectorId} ${binding.logicalKey}`).sort(), expected.sort());
});

test("an owner's own policy replaces the one the installation came with, and a broken one stops the server", () => {
  const own = JSON.stringify({ proxy_connector_ids: ["acme"] });
  const read = (policy: string) => connectorEnvironmentPolicyFromEnv({ [DEFAULT]: DEFAULT_POLICY, PDPP_CONNECTOR_ENVIRONMENT_POLICY: policy });
  assert.deepEqual(read(own), { approvedBindings: [], approvedProxyConnectorIds: ["acme"] });
  assert.throws(() => read("{"), /PDPP_CONNECTOR_ENVIRONMENT_POLICY must contain valid JSON/);
  assert.deepEqual(connectorEnvironmentPolicyFromEnv({}), { approvedBindings: [], approvedProxyConnectorIds: [] });
});

/** Fills in the file's variables as Docker Compose 2.23 does: a default ends at the first closing brace. */
function asOldCompose(text: string, env: Record<string, string>): string {
  return text.replace(/\$\{(\w+):-([^}]*)\}/g, (_whole, name: string, fallback: string) => env[name] || fallback);
}

test("an older Docker Compose gives the server the same policy, with ours and with an owner's own", () => {
  const own = JSON.stringify({ bindings: [], proxy_connector_ids: ["acme"] });
  const read = (env: Record<string, string>) => {
    const filled = asOldCompose(COMPOSE, env);
    const value = (name: string) =>
      new RegExp(`^ {6}${name}: (?:>-\\n)?((?:.*)(?:\\n {8}.*)*)`, "m").exec(filled)?.[1]?.trim() ?? "";
    return connectorEnvironmentPolicyFromEnv({
      [DEFAULT]: value(DEFAULT),
      PDPP_CONNECTOR_ENVIRONMENT_POLICY: value("PDPP_CONNECTOR_ENVIRONMENT_POLICY"),
    });
  };
  for (const env of [{}, { PDPP_CONNECTOR_ENVIRONMENT_POLICY: "" }] as Record<string, string>[]) {
    assert.equal(read(env).approvedBindings.length, 4);
  }
  assert.deepEqual(read({ PDPP_CONNECTOR_ENVIRONMENT_POLICY: own }), { approvedBindings: [], approvedProxyConnectorIds: ["acme"] });
  // The form that broke: the same cut leaves a text that is not JSON.
  assert.throws(() => JSON.parse(asOldCompose(`\${POLICY:-${DEFAULT_POLICY}}`, {})));
});
