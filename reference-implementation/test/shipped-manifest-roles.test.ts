// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { parseFieldRole, VALID_FIELD_ROLES } from "../vendor/display/src/record/declared-field-roles.ts";

const fixtureRoot = new URL("./fixtures/shipped-manifests/connectors/", import.meta.url);
const pinnedProfileRoot = new URL("../server/local-collector-profiles/", import.meta.url);

async function pinnedProfileRoleErrors(root: URL): Promise<string[]> {
  const files = (await readdir(root)).filter((name) => name.endsWith(".json") && !name.endsWith(".pin.json")).sort();
  const errors = await Promise.all(files.map(async (name) => {
    const profile: unknown = JSON.parse(await readFile(new URL(name, root), "utf8"));
    return manifestRoleErrors(profile, `local-collector-profiles/${name}`);
  }));
  return errors.flat();
}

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

test("pinned desktop collector profiles use only known field roles", async () => {
  assert.deepEqual(await pinnedProfileRoleErrors(pinnedProfileRoot), [], "Every pinned profile x_pdpp_role must appear in VALID_FIELD_ROLES.");
});

test("a misspelt role in a pinned profile is caught", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pinned-roles-"));
  try {
    await writeFile(join(dir, "example.json"), JSON.stringify({ streams: [{ schema: { properties: { at: { x_pdpp_role: "evnt-time" } } } }] }));
    await writeFile(join(dir, "example.pin.json"), JSON.stringify({ x_pdpp_role: "not-checked-metadata" }));
    assert.deepEqual(await pinnedProfileRoleErrors(pathToFileURL(`${dir}/`)), [
      'local-collector-profiles/example.json:$.streams[0].schema.properties.at.x_pdpp_role: unknown x_pdpp_role "evnt-time"',
    ]);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("a misspelt role reports its manifest and nested schema field", () => {
  const manifest = { streams: [{ schema: { properties: { eventAt: { x_pdpp_role: "evnt-time" } } } }] };
  assert.deepEqual(manifestRoleErrors(manifest, "example/manifest.json"), [
    'example/manifest.json:$.streams[0].schema.properties.eventAt.x_pdpp_role: unknown x_pdpp_role "evnt-time"',
  ]);
});

test("known annotations and unknown names still do not create card slots", () => {
  for (const annotation of ["media", "blob-reference", "reading-path", "attachments", "evnt-time"]) {
    assert.equal(parseFieldRole(annotation), null, annotation);
  }
  assert.equal(parseFieldRole("event-time"), "event-time");
});
