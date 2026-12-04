// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
test("server-read fallback catches preserve framework control flow", async () => {
  for (const file of ["./page.tsx", "../sync-history/page.tsx", "../data-sources/page.tsx", "./[traceId]/page.tsx", "../server-checks/technical/page.tsx", "../apps/grant-packages/[packageId]/page.tsx", "../sync-history/[runId]/stream/page.tsx"]) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /catch\s*\{/, file);
    assert.match(source, /unstable_rethrow\(error\)|readServerData\(optionalServerData/, file);
  }
});
