// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { SCENE_WORLD_ENV, startSceneServer, type WorldSeams, worldConnectorRegistrySeams } from "./helpers/world-seams.ts";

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

test("world seams require PDPP_SCENE_WORLD=1 and refuse production", () => {
  assert.throws(() => worldConnectorRegistrySeams(seams, {}), /PDPP_SCENE_WORLD=1/);
  assert.throws(() => worldConnectorRegistrySeams(seams, { [SCENE_WORLD_ENV]: "true", NODE_ENV: "production" }), /refused/);
  assert.throws(() => worldConnectorRegistrySeams(seams, { [SCENE_WORLD_ENV]: "1", NODE_ENV: "production" }), /refused/);
});

test("world seams reach the install service only in a scene world", () => {
  const options = worldConnectorRegistrySeams(seams, { [SCENE_WORLD_ENV]: "1" });
  assert.equal(options.catalogLoader, seams.connectorRegistry?.catalogLoader);
  assert.equal(options.installArtifact, seams.connectorRegistry?.installArtifact);
  assert.equal(options.fetchCatalogManifest, seams.connectorRegistry?.fetchCatalogManifest);
});

test("scene entry refuses production world seams before initializing the server", async () => {
  const { startServer } = await import("../server/index.ts");
  const previous = process.env[SCENE_WORLD_ENV];
  const previousNodeEnv = process.env.NODE_ENV;
  delete process.env[SCENE_WORLD_ENV];
  process.env.NODE_ENV = "production";
  try {
    for (const sceneFlag of [undefined, "1"]) {
      if (sceneFlag === undefined) delete process.env[SCENE_WORLD_ENV];
      else process.env[SCENE_WORLD_ENV] = sceneFlag;
      assert.throws(() => startSceneServer(startServer, {
        get logger(): never { throw new Error("server initialization reached"); },
      }, seams), /World seams are refused/);
    }
  } finally {
    if (previous === undefined) delete process.env[SCENE_WORLD_ENV];
    else process.env[SCENE_WORLD_ENV] = previous;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});
