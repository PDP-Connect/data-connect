// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Shared by CI classification and the affected selector.
const PACKAGE_INPUT = /^(?:package\.json|npm-shrinkwrap\.json|package-lock\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|deno\.lock|Cargo\.toml|go\.mod|go\.sum|pyproject\.toml|[^/]+\.lock)$/;

export function forcesFullRi(path: string): boolean {
  return path.startsWith(".github/") || path.startsWith("packages/")
    || PACKAGE_INPUT.test(path.split("/").at(-1) ?? "");
}

export function isConsoleRiInput(path: string): boolean {
  return path.startsWith("apps/console/");
}

export function isRiImpactPath(path: string): boolean {
  return path.startsWith("reference-implementation/") || forcesFullRi(path) || isConsoleRiInput(path);
}

export const CONSOLE_DEPENDENT_TESTS = [
  "test/composed-origin.test.ts",
  "test/dashboard-proxy-redirect.test.ts",
] as const;

export const CONSOLE_SERVER_MODULES = [
  "server/hosted-ui.ts", // consumes generated Console tokens and shared mark/styles
  "server/routes/hosted-ui-asset.ts", // serves that Console-derived stylesheet
] as const;

export function referencesConsoleBuild(source: string): boolean {
  return /apps[\\/]console|PDPP_TEST_NEXT_DIST_DIR|(?:require|ensure|createOwned|cleanupOwned)ConsoleBuild|\.next[\\/]standalone/.test(source)
    || /["']apps["']\s*,\s*["']console["']/.test(source);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const changed = readFileSync(0, "utf8").split("\0");
  process.stdout.write(changed.some(isRiImpactPath) ? "true\n" : "false\n");
}
