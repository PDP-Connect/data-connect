// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { safeHref } from "./safe-href.ts";

// Risk: an app-supplied address becomes a link whatever its scheme. Oracle: the href it yields.

test("only absolute http and https addresses become links", () => {
  assert.equal(safeHref("https://app.example/privacy"), "https://app.example/privacy");
  assert.equal(safeHref("http://localhost:3000/x"), "http://localhost:3000/x");
  for (const bad of ["javascript:alert(1)", " javascript:alert(1)", "JAVASCRIPT:alert(1)", "data:text/html,x", "file:///etc/passwd", "/relative", "//host/path", "not a url", "", null, undefined]) {
    assert.equal(safeHref(bad), null, String(bad));
  }
});
