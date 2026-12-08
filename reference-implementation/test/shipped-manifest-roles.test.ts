// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { parseFieldRole, VALID_FIELD_ROLES } from "../vendor/display/src/record/declared-field-roles.ts";

const fixtureRoot = new URL("./fixtures/shipped-manifests/connectors/", import.meta.url);

function manifestRoleErrors(value: unknown, file: string, path = "$"): string[] {
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([name, child]) => {
    const field = Array.isArray(value) ? `${path}[${name}]` : `${path}.${name}`;
    if (name !== "x_pdpp_role") return manifestRoleErrors(child, file, field);
    if (typeof child === "string" && Object.hasOwn(VALID_FIELD_ROLES, child)) return [];
    return [`${file}:${field}: unknown x_pdpp_role ${JSON.stringify(child)}`];
  });
}

test("shipped connector manifests use only known field roles", async () => {
  const entries = await readdir(fixtureRoot, { withFileTypes: true });
  const connectorFolders = entries.filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();
  assert.notEqual(connectorFolders.length, 0, "expected shipped connector fixtures");
  const errors = await Promise.all(connectorFolders.map(async (connector) => {
    const file = `${connector}/manifest.json`;
    const manifest: unknown = JSON.parse(await readFile(new URL(file, fixtureRoot), "utf8"));
    return manifestRoleErrors(manifest, file);
  }));
  assert.deepEqual(errors.flat(), [], "Every x_pdpp_role must appear in VALID_FIELD_ROLES.");
});

test("a misspelt role reports its manifest and nested schema field", () => {
  const manifest = { streams: [{ schema: { properties: { eventAt: { x_pdpp_role: "evnt-time" } } } }] };
  assert.deepEqual(manifestRoleErrors(manifest, "example/manifest.json"), [
    'example/manifest.json:$.streams[0].schema.properties.eventAt.x_pdpp_role: unknown x_pdpp_role "evnt-time"',
  ]);
});

test("known annotations and unknown names still do not create card slots", () => {
  for (const annotation of ["media", "blob-reference", "reading-path", "evnt-time"]) {
    assert.equal(parseFieldRole(annotation), null, annotation);
  }
  assert.equal(parseFieldRole("event-time"), "event-time");
});
