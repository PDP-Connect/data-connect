// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readdirSync } from "node:fs";

/** The Vite library build writes its extracted CSS at the output root. */
export function benchmarkStylesheetLinks(dist: string): string {
  const files = readdirSync(dist, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".css"))
    .map((entry) => entry.name)
    .sort();
  if (!files.length) throw new Error("Benchmark build emitted no root stylesheet.");
  return files
    .map((name) => `<link rel="stylesheet" href="/${encodeURIComponent(name)}">`)
    .join("");
}
