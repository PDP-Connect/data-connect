// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Shared by CI classification and the affected selector.
const PACKAGE_INPUT = /^(?:package\.json|npm-shrinkwrap\.json|package-lock\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|deno\.lock|Cargo\.toml|go\.mod|go\.sum|pyproject\.toml|[^/]+\.lock)$/;

// Repo-root inputs the reference suite runs or generates; no import graph reaches them.
const ROOT_RI_INPUT = /^(?:scripts\/test-sandbox\/|scripts\/test-scratch\/|scripts\/ci-test-resource-sampler\.(?:test\.)?mjs$|public\/desktop-ui-tokens\.generated\.css$)/u;

export function forcesFullRi(path: string): boolean {
  return path.startsWith(".github/") || path.startsWith("packages/") || ROOT_RI_INPUT.test(path)
    || PACKAGE_INPUT.test(path.split("/").at(-1) ?? "");
}

export function isConsoleRiInput(path: string): boolean {
  return path.startsWith("apps/console/");
}

// Console sources that generate hosted-UI tokens. Other Console changes start no
// reference run; in a PR that already runs it, they still select Console tests.
const CONSOLE_TOKEN_INPUTS = new Set([
  "apps/console/src/styles/ink-carbon.css",
  "apps/console/src/styles/grammar-tokens.css",
]);

export function isRiImpactPath(path: string): boolean {
  return path.startsWith("reference-implementation/") || forcesFullRi(path) || CONSOLE_TOKEN_INPUTS.has(path);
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
