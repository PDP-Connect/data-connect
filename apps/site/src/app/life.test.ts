// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The page may only show a source the app ships. These checks read the shipped connector manifests and fail
// when the page names a source that is not there, shows one twice, or leaves a shipped one out.

import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { DESIGN_MOMENTS, LIFE_AREAS, SAME_SERVICE, SOURCE_COUNT, STAGE_TILES } from "./life.ts";

const HERE = dirname(new URL(import.meta.url).pathname);
const SHIPPED = join(HERE, "../../../../reference-implementation/test/fixtures/shipped-manifests/connectors");
const PENDING = join(HERE, "../pending-manifests");

/** Every connector key with a manifest: shipped, or waiting to be published (pending-manifests). */
const known = new Set([
  ...readdirSync(SHIPPED).filter((key) => existsSync(join(SHIPPED, key, "manifest.json"))),
  ...readdirSync(PENDING).map((file) => file.replace(/\.json$/, "")),
]);
const shown = LIFE_AREAS.flatMap((area) => area.sources.map((source) => source.id));

test("every source on the page is a connector with a manifest", () => {
  const named = [...shown, ...STAGE_TILES, ...DESIGN_MOMENTS.flatMap((moment) => moment.sources.map((source) => source.id))];
  assert.deepEqual(named.filter((id) => !known.has(id)), []);
});

test("the wall shows each source once, and the count in the copy is the wall's", () => {
  assert.deepEqual(shown.filter((id, index) => shown.indexOf(id) !== index), []);
  assert.equal(SOURCE_COUNT, shown.length);
});

test("every shipped connector is on the wall, or is a second way to collect a source that is", () => {
  const shipped = readdirSync(SHIPPED).filter((key) => existsSync(join(SHIPPED, key, "manifest.json")));
  assert.deepEqual(shipped.filter((key) => !shown.includes(key) && !(SAME_SERVICE[key] && shown.includes(SAME_SERVICE[key]))), []);
});

test("every tile on the stage is on the wall, and each moment's sources have a tile to wake", () => {
  assert.deepEqual(STAGE_TILES.filter((id) => !shown.includes(id)), []);
  assert.deepEqual(DESIGN_MOMENTS.flatMap((moment) => moment.sources.map((source) => source.id)).filter((id) => !STAGE_TILES.includes(id)), []);
});
