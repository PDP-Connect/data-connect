// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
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

// Console sources that generate hosted-UI tokens.
const CONSOLE_TOKEN_INPUTS = new Set([
  "apps/console/src/styles/ink-carbon.css",
  "apps/console/src/styles/grammar-tokens.css",
]);

export function isRiImpactPath(path: string): boolean {
  return path.startsWith("reference-implementation/") || forcesFullRi(path) || CONSOLE_TOKEN_INPUTS.has(path);
}

// Server tests inspect the Console source tree and exercise its routes. Limit
// the fast path to audited presentation styles that those tests do not read.
// In particular, hosted-ui-fonts.test.ts reads the consent stylesheet directly.
const CONSOLE_ONLY_STYLES = new Set([
  "apps/console/src/app/(console)/components/shell-account.module.css",
  "apps/console/src/app/(console)/settings/people/people-roster.module.css",
  "apps/console/src/app/invite/invite.module.css",
]);

function classifyPrPaths(changed: string[]): "console-only" | "full" | "reference" | "other" {
  if (changed.length === 0 || changed.some(forcesFullRi)) return "full";
  if (changed.every((path) => CONSOLE_ONLY_STYLES.has(path))) return "console-only";
  if (changed.some(isConsoleRiInput)) return "full";
  return changed.some(isRiImpactPath) ? "reference" : "other";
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

function isSupersededPrHead(): boolean {
  const { GITHUB_RUN_ATTEMPT, PR_NUMBER, PR_HEAD } = process.env;
  if (GITHUB_RUN_ATTEMPT !== "1" || !/^\d+$/.test(PR_NUMBER ?? "") || !/^[a-f0-9]{40}$/.test(PR_HEAD ?? "")) return false;
  try {
    // The public pull ref reflects the current source head, unlike GITHUB_SHA,
    // which identifies the synthetic merge checkout captured by this event.
    const live = execFileSync("git", ["ls-remote", "origin", `refs/pull/${PR_NUMBER}/head`], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 8_000,
    }).split("\t")[0] ?? "";
    return /^[a-f0-9]{40}$/.test(live) && live !== PR_HEAD;
  } catch {
    // An unavailable remote supplies no evidence that a run can stop.
    return false;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Compare the exact checkout tested by the jobs to its base parent. Disabling
  // rename detection makes both paths count. NUL keeps unusual names intact.
  const { EVENT_NAME, BASE_REF, FULL_CI } = process.env;
  if (EVENT_NAME !== "pull_request") {
    process.stdout.write("full false\n");
  } else if (BASE_REF !== "main" && isSupersededPrHead()) {
    process.stdout.write("stale false\n");
  } else {
    const changed = execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD", "--"], {
      encoding: "utf8",
    }).split("\0").filter(Boolean);
    const scope = classifyPrPaths(changed);
    const requiresFullSuite = FULL_CI === "true" ||
      (BASE_REF === "main" && (scope === "console-only" || process.argv.includes("--require-full-on-main")));
    // Test fixtures and helpers count too: a test-tree guard may read them even
    // when the affected-test graph contains no import edge to the changed path.
    const testFileRatchets = changed.length === 0 || changed.some((path) =>
      path.startsWith("reference-implementation/test/") ||
      path === ".github/workflows/reference-implementation.yml"
    );
    process.stdout.write(`${requiresFullSuite ? "full" : scope} ${testFileRatchets}\n`);
  }
}
