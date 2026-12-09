// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PAGE_FILE = fileURLToPath(new URL("./page.tsx", import.meta.url));

// Which sources a member is offered is proven against a real server in settings/member-page-access.test.ts.
test("the page reads one install snapshot whatever the caller's role", async () => {
  const page = await readFile(PAGE_FILE, "utf8");
  assert.doesNotMatch(page, /ownerAccess\.isAdmin \? getConnectorInstallSnapshot/);
});

test("the install snapshot skips the local sources read unless asked", async () => {
  const client = await readFile(fileURLToPath(new URL("../../lib/connector-install-client.ts", import.meta.url)), "utf8");
  assert.match(client, /includeLocalSources \? listConnectorLocalSources\(\)/);
});
