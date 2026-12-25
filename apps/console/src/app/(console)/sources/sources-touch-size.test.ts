// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));

test("the touch-size comment says native fields do change size", async () => {
  const css = await readFile(`${HERE}../../globals.css`, "utf8");
  assert.match(css, /its drawn size does change/);
  assert.doesNotMatch(css, /The drawn control does not change:/);
});
