// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A standard Docker install needs no step by the owner: docker-compose.yml lets each shipped connector read every
 * variable for local files or a helper program that the file itself sets.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { composeConnectorChildEnvironment, parseConnectorEnvironmentPolicy } from "../runtime/connector-child-environment.ts";
import { canonicalConnectorKeyFromManifest } from "../server/connector-key.ts";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";

const COMPOSE = readFileSync(new URL("../../docker-compose.yml", import.meta.url), "utf8");
const DEFAULT_POLICY = /PDPP_CONNECTOR_ENVIRONMENT_POLICY: >-\n\s+\$\{PDPP_CONNECTOR_ENVIRONMENT_POLICY:-(\{[\s\S]*?\]\})\}\n/.exec(COMPOSE)?.[1];

interface Needs {
  external_tools?: { detect?: { executable_env_override?: string } }[];
  local_paths?: { home_env_override?: string; paths?: { env_override?: string }[] };
}

test("docker-compose.yml allows each connector the local path variables that it sets, and no other variable", () => {
  assert.ok(DEFAULT_POLICY, "the file has a default policy");
  const { approvedBindings } = parseConnectorEnvironmentPolicy(DEFAULT_POLICY);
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
