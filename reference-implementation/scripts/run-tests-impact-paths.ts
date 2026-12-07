// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The public CI classifier and affected selector share this exact boundary.
const OUTSIDE_EXACT = new Set([
  ".github/workflows/reference-implementation.yml",
  ".github/actions/reference-dependencies/action.yml",
  "package.json",
  "package-lock.json",
  "apps/console/src/styles/ink-carbon.css",
  "apps/console/src/styles/grammar-tokens.css",
  "public/desktop-ui-tokens.generated.css",
  "scripts/ci-test-resource-sampler.mjs",
  "scripts/ci-test-resource-sampler.test.mjs",
]);
const OUTSIDE_PREFIXES = ["scripts/test-sandbox/", "scripts/test-scratch/"];

export function isOutsideRiInput(path: string): boolean {
  return OUTSIDE_EXACT.has(path) || OUTSIDE_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function isRiImpactPath(path: string): boolean {
  return path.startsWith("reference-implementation/") || isOutsideRiInput(path);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const changed = readFileSync(0, "utf8").split("\0");
  process.stdout.write(changed.some(isRiImpactPath) ? "true\n" : "false\n");
}
