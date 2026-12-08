// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
test("technical filters reset continuation and distinguish empty search results", async () => {
  const page = await readFile(new URL("./page.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(page, /name="cursor"/);
  assert.match(page, /No access records match these filters/);
  assert.doesNotMatch(page, /listConnectorManifests\(\)\.catch/);
  const connect = await readFile(new URL("../../connect-an-app/technical/page.tsx", import.meta.url), "utf8");
  assert.match(connect, /href=\{`\/connect-an-app\/technical\?client_identity=/);
  assert.doesNotMatch(connect, /listAppAccess\(\)\.catch/);
});
