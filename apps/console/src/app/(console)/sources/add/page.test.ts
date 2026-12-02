// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PAGE_FILE = fileURLToPath(new URL("./page.tsx", import.meta.url));

test("every signed-in person reads the install facts; only an admin reads or sees local sources and Uninstall", async () => {
  const page = await readFile(PAGE_FILE, "utf8");
  assert.match(page, /getConnectorInstallSnapshot\(\{ includeLocalSources: ownerAccess\.isAdmin \}\)/);
  assert.doesNotMatch(page, /ownerAccess\.isAdmin \? getConnectorInstallSnapshot/);
  assert.match(page, /ownerAccess\.isAdmin \? <LocalConnectorSourcesPanel/);
  assert.match(page, /canUninstall=\{ownerAccess\.isAdmin\}/);
  assert.match(page, /installLifecycleByConnector = installSnapshot\s*\?\s*buildConnectorInstallLifecycleByConnector/);
});

test("the install snapshot skips the local sources read unless asked", async () => {
  const client = await readFile(fileURLToPath(new URL("../../lib/connector-install-client.ts", import.meta.url)), "utf8");
  assert.match(client, /includeLocalSources \? listConnectorLocalSources\(\)/);
});
