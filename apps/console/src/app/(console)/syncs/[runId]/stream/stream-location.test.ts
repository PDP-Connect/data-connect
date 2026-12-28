// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseLocation } from "./stream-location.ts";

test("only a website has an address label", () => {
  assert.equal(parseLocation("https://b.example/sign-in")?.hostname, "b.example");
  for (const url of ["about:blank", "data:text/html,x", "blob:https://b.example/1", "", "not an address"]) {
    assert.equal(parseLocation(url), null, url);
  }
});

test("the viewer takes every address as it comes, so a blanked window loses the label of the site before it", async () => {
  const source = await readFile(fileURLToPath(new URL("stream-viewer.tsx", import.meta.url)), "utf8");
  assert.match(source, /setLocation\(parseLocation\(parsed\.value\.url, parsed\.value\.title\)\);/);
});
