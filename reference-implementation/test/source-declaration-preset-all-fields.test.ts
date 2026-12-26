// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Core "Selection request", Defaults: a stream in a selection preset may carry `fields: ["*"]`, "every permitted field",
 * and the marker "is valid even when the stream declares `selection.fields: false`". The fixture is the example of
 * "SourceDeclaration structure" in spec-core.md, copied without a change; its preset uses the marker.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { registerConnector } from "../server/auth.ts";
import { resolveCoreSelection } from "../server/core-source-authorization.ts";
import { closeDb, initDb } from "../server/db.ts";
import { requireOfferedSourceDeclaration, requireSourceDeclaration } from "../server/source-declaration.ts";

type PresetStream = { fields?: string[]; name: string; view?: string };
interface Example {
  selection_presets: { id: string; label: string; streams: PresetStream[] }[];
  streams: { name: string; selection: { fields: boolean; resources: boolean } }[];
}

const example = (): Example =>
  JSON.parse(readFileSync(new URL("./fixtures/spec-example-source-declaration.json", import.meta.url), "utf8")) as Example;

const PLAY_EVENT_FIELDS = ["duration_ms", "id", "played_at", "track_id"];

function resolvedPreset(declaration: Example) {
  return resolveCoreSelection({ selection_preset: "listening_history" }, declaration).map(({ fields, name }) => [name, fields]);
}

test("the specification's example description is accepted, offered now or kept from before, and registers a connector", async () => {
  assert.deepEqual(requireOfferedSourceDeclaration(example()), example());
  assert.deepEqual(requireSourceDeclaration(example()), example());
  initDb(":memory:");
  try {
    const declaration = example();
    const streams = declaration.streams.map((stream) => ({
      ...stream,
      coverage_strategy: "full_inventory",
      freshness_strategy: "manual_as_of",
    }));
    await registerConnector({
      connector_id: "spec-example",
      display_name: "Example",
      protocol_version: "0.1.0",
      source_declaration: declaration,
      streams,
      version: "1.0.0",
    });
  } finally {
    closeDb();
  }
});

test("the marker in a preset becomes every field of the stream; a view beside it is unchanged", () => {
  assert.deepEqual(resolvedPreset(example()), [
    ["top_artists", ["id", "name", "genres"]],
    ["play_events", PLAY_EVENT_FIELDS],
  ]);
});

test("the marker is valid in a stream that takes no field list", () => {
  const declaration = example();
  for (const stream of declaration.streams) stream.selection.fields = false;
  assert.deepEqual(resolvedPreset(declaration)[1], ["play_events", PLAY_EVENT_FIELDS]);
});

test("the marker beside another field, and a field the stream does not have, are still refused", () => {
  for (const fields of [["*", "id"], ["id", "*"], ["no_such_field"], ["**"]]) {
    const declaration = example();
    const stream = declaration.selection_presets[0]?.streams[1];
    assert.ok(stream);
    stream.fields = fields;
    assert.throws(
      () => requireOfferedSourceDeclaration(declaration),
      /\/selection_presets\/0\/streams\/1\/fields: source\.declaration\.unknown_schema_field/u,
      JSON.stringify(fields)
    );
  }
});
