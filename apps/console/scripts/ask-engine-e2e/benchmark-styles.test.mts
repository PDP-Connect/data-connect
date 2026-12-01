// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("benchmark index uses stylesheets from the bundle it just built", async () => {
  const run = readFileSync(new URL("./run.mts", import.meta.url), "utf8");
  assert.match(run, /opts\.benchmark \? benchmarkStylesheetLinks\(dist\) : ""/);
  const { benchmarkStylesheetLinks } = await import("./benchmark-styles.mts");
  const dist = mkdtempSync(join(tmpdir(), "benchmark-css-"));
  try {
    writeFileSync(join(dist, "page.js"), "");
    assert.throws(() => benchmarkStylesheetLinks(dist), /no root stylesheet/);
    writeFileSync(join(dist, "build-name.941.css"), "");
    assert.equal(benchmarkStylesheetLinks(dist), '<link rel="stylesheet" href="/build-name.941.css">');
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});
