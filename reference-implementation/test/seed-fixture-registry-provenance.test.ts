// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The bundled seed connector runs only for a manifest that is one of the
 * shipped reference fixtures. Fixtures reach the controller through the
 * registry, which stores a normalized form, so the check must still recognize
 * each fixture after that round trip, and must still refuse a registered
 * manifest that only looks like one.
 */

import "./helpers/use-temp-data-dir.ts";

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resolveDefaultConnectorPath } from "../runtime/controller.ts";
import { getConnectorManifest, registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";

const FIXTURES_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "..", "fixtures", "seed-manifests");

test("every shipped fixture still selects the seed after registry storage, and a registered lookalike does not", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pdpp-seed-provenance-"));
  closeDb();
  initDb(join(directory, "pdpp.sqlite"));
  t.after(() => {
    closeDb();
    rmSync(directory, { force: true, recursive: true });
  });

  // northstar-hr is a provider-native manifest, configured rather than
  // registered as a connector, so it never reaches the connector registry.
  const files = readdirSync(FIXTURES_DIR).filter((file) => file.endsWith(".json") && file !== "northstar-hr.json");
  assert.deepEqual(files.sort(), ["github.json", "reddit.json", "spotify.json"]);
  for (const file of files) {
    const fixture = JSON.parse(readFileSync(join(FIXTURES_DIR, file), "utf8")) as Record<string, unknown>;
    const connectorId = await registerConnector(fixture);
    const stored = (await getConnectorManifest(connectorId)) as unknown as { manifest?: unknown } | null;
    const manifest = (typeof stored?.manifest === "string" ? JSON.parse(stored.manifest) : stored) as Parameters<
      typeof resolveDefaultConnectorPath
    >[1];
    assert.ok(manifest, `${file} is registered`);
    assert.ok(resolveDefaultConnectorPath(connectorId, manifest), `${file} selects the seed after storage`);
    // The same registered manifest with one stream schema changed is not the fixture.
    const streams = (manifest as unknown as { streams: Record<string, unknown>[] }).streams;
    const lookalike = {
      ...manifest,
      streams: streams.map((stream, index) => (index === 0 ? { ...stream, schema: { type: "object" } } : stream)),
    } as typeof manifest;
    assert.equal(resolveDefaultConnectorPath(connectorId, lookalike), null, `${file} lookalike is refused`);
  }
});
