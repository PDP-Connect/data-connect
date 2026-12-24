// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { getConnectorManifest, registerConnector } from "../server/auth.ts";
import { initDb } from "../server/db.ts";
import { requireRecordSchemaMeta } from "../server/source-declaration.ts";
import { FIXTURE_PUBLISHER } from "./helpers/fixture-source-declaration.ts";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";

const KEY = "schema-fixture";
const schema = (extra: Record<string, unknown> = {}) => ({ type: "object", properties: { id: { type: "string" } }, ...extra });

function manifest(extra: Record<string, unknown>) {
  const stream = (name: string, value: object) => ({ name, primary_key: ["id"], schema: value, selection: { fields: true, resources: true } });
  return {
    connector_id: KEY, version: "1.0.0",
    source_declaration: {
      declaration_version: "schema-test.v1", display: { name: "Schema test" }, protocol_version: "0.1.0",
      publisher: { id: FIXTURE_PUBLISHER }, source: { id: "https://fixture.invalid/source/schema", kind: "connector" },
      streams: ["first", "second"].map((name) => ({ ...stream(name, schema()), semantics: "mutable_state" })),
    },
    streams: [stream("first", schema()), stream("second", schema(extra))],
  };
}

test("registration rejects an invalid second schema before retaining the manifest", async () => {
  initDb(":memory:");
  for (const extra of [{ maxProperties: "many" }, { properties: { id: { type: "text" } } }]) {
    await assert.rejects(registerConnector(manifest(extra), { skipDerivedRepair: true }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: string }).code, "invalid_request");
      assert.match(error.message, /second.*\/streams\/1\/schema/);
      return true;
    });
    assert.equal(await getConnectorManifest(KEY), null);
  }
  await registerConnector(manifest({ "x-note": "An annotation is allowed" }), { skipDerivedRepair: true });
  assert.ok(await getConnectorManifest(KEY));
});

test("a new declaration may not name a time field that holds no date; an installed one stays readable", async () => {
  initDb(":memory:");
  const offered = manifest({});
  const properties = { id: { type: "string" }, played: { type: "integer" } };
  const [stream] = offered.source_declaration.streams;
  Object.assign(stream as object, { consent_time_field: "played", schema: { properties, type: "object" } });
  await assert.rejects(registerConnector(offered, { skipDerivedRepair: true }), /ineligible_consent_time_field/);
  assert.equal(await getConnectorManifest(KEY), null);
  await registerConnector(offered, { skipDerivedRepair: true, verifiedSourceDeclaration: true });
  assert.ok(await getConnectorManifest(KEY));
});

test("a new connector that brings no declaration of its own is held to the same time field rule", async () => {
  initDb(":memory:");
  const offered: Omit<ReturnType<typeof manifest>, "source_declaration"> & { source_declaration?: unknown } = manifest({});
  delete offered.source_declaration;
  const [stream] = offered.streams;
  const withTime = (played: object) =>
    Object.assign(stream as object, { consent_time_field: "played", schema: schema({ properties: { id: { type: "string" }, played } }) });
  for (const played of [{ type: "integer" }, { type: "string" }, { type: "string", format: "email" }]) {
    withTime(played);
    await assert.rejects(registerConnector(offered, { skipDerivedRepair: true }), /consent_time_field 'played' must have the format/);
  }
  assert.equal(await getConnectorManifest(KEY), null);
  await registerConnector(offered, { replaceAcceptedDigest: true, skipDerivedRepair: true });
  assert.ok(await getConnectorManifest(KEY), "an installed or shipped package from an earlier release stays usable");
  withTime({ type: ["string", "null"], format: "date-time" });
  await registerConnector({ ...offered, version: "1.0.1" }, { skipDerivedRepair: true });
  assert.ok(await getConnectorManifest(KEY));
});

function checkManifest(name: string, value: unknown): void {
  assert.ok(value && typeof value === "object", name);
  const manifest = value as { streams?: { name: string; schema: object }[]; source_declaration?: { streams?: { name: string; schema: object }[] } };
  for (const streams of [manifest.streams ?? [], manifest.source_declaration?.streams ?? []]) {
    for (const [index, stream] of streams.entries()) {
      requireRecordSchemaMeta(stream.schema, stream.name, `${name}/streams/${index}/schema`);
    }
  }
}

test("shipped and seed manifest record schemas satisfy the 2020-12 meta-schema", () => {
  const shipped = readShippedManifests();
  assert.ok(shipped.length > 0);
  for (const entry of shipped) checkManifest(entry.file, entry.manifest);
  const seed = new URL("../fixtures/seed-manifests/", import.meta.url);
  for (const file of readdirSync(seed).filter((name) => name.endsWith(".json"))) {
    checkManifest(file, JSON.parse(readFileSync(new URL(file, seed), "utf8")));
  }
});
