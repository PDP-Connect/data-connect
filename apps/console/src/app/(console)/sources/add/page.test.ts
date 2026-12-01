// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PAGE_FILE = fileURLToPath(new URL("./page.tsx", import.meta.url));

test("non-admin source pages do not read or render connector install details", async () => {
  const page = await readFile(PAGE_FILE, "utf8");
  assert.match(page, /ownerAccess\.isAdmin \? getConnectorInstallSnapshot\(\) : Promise\.resolve\(null\)/);
  assert.match(page, /ownerAccess\.isAdmin \? <LocalConnectorSourcesPanel/);
  assert.match(page, /ownerAccess\.isAdmin\s*\?\s*buildConnectorInstallLifecycleByConnector/);
});
