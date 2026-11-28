// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { SCENE_WORLD_ENV, type WorldSeams, worldConnectorRegistrySeams } from "../server/world-seams.ts";

const seams: WorldSeams = {
  connectorRegistry: {
    catalogLoader: async () => [],
    fetchCatalogManifest: async () => ({}),
    installArtifact: () => undefined,
  },
};

test("world seams are off unless a world passes them", () => {
  assert.deepEqual(worldConnectorRegistrySeams(undefined, {}), {});
  assert.deepEqual(worldConnectorRegistrySeams({}, {}), {});
});

test("world seams are refused without PDPP_SCENE_WORLD=1", () => {
  assert.throws(() => worldConnectorRegistrySeams(seams, {}), /PDPP_SCENE_WORLD=1/);
  assert.throws(() => worldConnectorRegistrySeams(seams, { [SCENE_WORLD_ENV]: "true", NODE_ENV: "production" }), /refused/);
});

test("world seams reach the install service only in a scene world", () => {
  const options = worldConnectorRegistrySeams(seams, { [SCENE_WORLD_ENV]: "1" });
  assert.equal(options.catalogLoader, seams.connectorRegistry?.catalogLoader);
  assert.equal(options.installArtifact, seams.connectorRegistry?.installArtifact);
  assert.equal(options.fetchCatalogManifest, seams.connectorRegistry?.fetchCatalogManifest);
});
