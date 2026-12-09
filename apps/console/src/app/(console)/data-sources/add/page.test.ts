// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PAGE_FILE = fileURLToPath(new URL("./page.tsx", import.meta.url));

test("only an admin is offered sources set up on the computer that runs DataConnect", async () => {
  const page = await readFile(PAGE_FILE, "utf8");
  assert.match(page, /readIsInvitedPerson\("\/data-sources\/add"\)/);
  assert.match(page, /invited\s*\?\s*\{ \.\.\.read, catalog: read\.catalog\.filter\(\(entry\) => setupGroup\(entry\) !== "computer"\) \}\s*:\s*read/);
  assert.doesNotMatch(page, /ownerAccess\.isAdmin \? getConnectorInstallSnapshot/);
});

test("the install snapshot skips the local sources read unless asked", async () => {
  const client = await readFile(fileURLToPath(new URL("../../lib/connector-install-client.ts", import.meta.url)), "utf8");
  assert.match(client, /includeLocalSources \? listConnectorLocalSources\(\)/);
});
