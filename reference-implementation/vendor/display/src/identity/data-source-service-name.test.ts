// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { archivedSourceName, dataSourceServiceName } from "./data-source-service-name.ts";

const shipped = new URL("../../../../test/fixtures/shipped-manifests/connectors/", import.meta.url);
const manifests = readdirSync(shipped, { withFileTypes: true }).filter((dir) => dir.isDirectory()).map(({ name }) => ({
  key: name,
  manifest: JSON.parse(readFileSync(new URL(`${name}/manifest.json`, shipped), "utf8")) as Parameters<typeof dataSourceServiceName>[0],
}));

test("use the authored service name, then package display name, then generic key words", () => {
  assert.equal(dataSourceServiceName({ source: { display: { name: " Example Service " } }, display_name: "Package (Browser Sign-In)" }, "example"), "Example Service");
  assert.equal(dataSourceServiceName({ source: { display: { name: " " } }, display_name: "Package (Browser Sign-In)" }, "example"), "Package (Browser Sign-In)");
  assert.equal(dataSourceServiceName(undefined, "my_new-connector"), "My New Connector");
});

test("fallback key words preserve explicit mixed and uppercase spellings without guessing them", () => {
  assert.equal(dataSourceServiceName(undefined, "my_GitHub-API_eBook"), "My GitHub API eBook");
  assert.equal(dataSourceServiceName(undefined, "my_github-api"), "My Github Api");
});

test("an archived entry is called by its service's authored name, else Removed data source, never by a key", () => {
  assert.equal(archivedSourceName({ source: { display: { name: "Example Service" } } }), "Example Service");
  assert.equal(archivedSourceName({ display_name: "Package" }), "Package");
  assert.equal(archivedSourceName({ display_name: " " }), "Removed data source");
  assert.equal(archivedSourceName(null), "Removed data source");
});

test("every shipped manifest gives a nonempty name and no dashed or underscored raw key leaks", () => {
  assert.ok(manifests.length > 0);
  for (const { key, manifest } of manifests) {
    const name = dataSourceServiceName(manifest, key);
    assert.ok(name.trim(), key);
    if (/[-_]/u.test(key)) assert.notEqual(name, key);
  }
});

test("service naming and its consumers do not branch on shipped connector keys", () => {
  const repo = new URL("../../../../../", import.meta.url);
  const paths = [
    "reference-implementation/vendor/display/src/identity/connector-display.ts",
    "reference-implementation/vendor/display/src/identity/data-source-service-name.ts",
    "apps/console/src/app/(console)/sources/[connector]/source-page.tsx",
    "apps/console/src/app/(console)/sources/sources-view-model.ts",
    "apps/console/src/app/(console)/lib/source-status-words.ts",
    "apps/console/src/app/(console)/lib/connection-catalog.ts",
    "reference-implementation/vendor/operator-ui/src/explore/search-hit-attribution.ts",
    "reference-implementation/vendor/operator-ui/src/explore/explore-data-assembler.ts",
  ];
  const ids = new Set(manifests.flatMap(({ key }) => [key, key.replaceAll("_", "-")]));
  const decision = /(?:===|!==|\bcase|\[)\s*["']([a-z0-9_-]+)["']\s*(?::|,|\]|[?)]|$)|["']([a-z0-9_-]+)["']\s*(?:===|!==)/gu;
  for (const path of paths) {
    const lines = readFileSync(new URL(path, repo), "utf8").split("\n");
    for (const [index, line] of lines.entries()) {
      if (line.trimStart().startsWith("//")) continue;
      for (const match of line.matchAll(decision)) {
        assert.equal(ids.has(match[1] ?? match[2] ?? ""), false, `${path}:${index + 1}`);
      }
    }
  }
});
