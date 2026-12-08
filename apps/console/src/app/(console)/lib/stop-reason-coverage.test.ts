// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { resolveSyncCause } from "./sync-cause.ts";

/**
 * A stop reason that appears in the tests and fixtures is either worded in `reference-implementation/lib/sync-cause.ts`
 * or listed here as deliberately unknown, with the reason. A new reason in neither place fails this test, so a
 * data source's new word cannot reach the sources list as "DataConnect doesn't recognise" without someone choosing that.
 *
 * Scanned: the typed `terminal_reason` and `failure_reason` of runs, the code or message of a `connector_error`, and the
 * code of a scripted failed DONE in the hosted scenes. Each match is read the way the page reads it.
 */
const DELIBERATELY_UNKNOWN: Record<string, string> = {
  // Test-only words standing for "a reason nothing recognises".
  some_new_source_code: "the unrecognised-reason test in source-status-words.test.ts",
  unclassified_failure: "stands for an unrecognised reason in tests",
  some_source_code: "stands for an unrecognised code in the recovery-hint tests (the hint, not the code, decides there)",
  unexpected_error: "scripted connector failure with no recognised cause",
  failed: "a bare status word used as a reason in tests",
  browser_timeout: "stands for an unrecognised reason in a connection-evidence test",
  orphaned_started_run: "worded by cutOffByClose in source-status-words.ts, which reads the run's terminal reason itself",
  permission_error: "typed it is DataConnect's own access refusal; a data source reporting it is quoting an upstream API (TYPED_ONLY_CODES in sync-cause.ts), so it stays unrecognised",
};

const ROOT = join(import.meta.dirname, "../../../../../..");
const SELF = "stop-reason-coverage.test.ts";
const SCANNED = ["apps/console/src", "e2e/scenes", "reference-implementation/test/fixtures"];

function files(directory: string, found: string[] = []): string[] {
  for (const name of readdirSync(directory)) {
    if (name === "node_modules" || name === ".next") continue;
    const path = join(directory, name);
    if (statSync(path).isDirectory()) files(path, found);
    else if (/\.(test\.tsx?|json)$/.test(name) || directory.includes("scenes") || directory.includes("fixtures")) found.push(path);
  }
  return found;
}

const TYPED = /["']?(?:terminal_reason|failure_reason)["']?\s*[:=]\s*["']([a-z][a-z0-9_]+)["']/g;
const FAILED_DONE = /failedDone\(\s*["']([a-z][a-z0-9_]+)["']/g;
// A connector's error object: after `connector_error`, or any object literal with the protocol's required `retryable`.
const CONNECTOR_ERROR = /["']?connector_error["']?\s*[:=]\s*(\{[^{}]*\})|(\{[^{}]*["']?retryable["']?\s*:[^{}]*\})/g;
const SNAKE_VALUE = /["']?(?:code|message)["']?\s*:\s*["']([a-z][a-z0-9]*(?:_[a-z0-9]+)+)["']/g;

/** Every stop reason the tests and fixtures use, with how each is read: typed (the run's own reason) or reported (from the data source's error). */
function reasonsInUse(): Map<string, "typed" | "reported"> {
  const found = new Map<string, "typed" | "reported">();
  for (const root of SCANNED) {
    for (const path of files(join(ROOT, root))) {
      if (path.endsWith(SELF)) continue;
      const text = readFileSync(path, "utf8");
      for (const match of text.matchAll(TYPED)) found.set(match[1]!, "typed");
      for (const match of text.matchAll(FAILED_DONE)) found.set(match[1]!, found.get(match[1]!) ?? "reported");
      for (const error of text.matchAll(CONNECTOR_ERROR)) {
        for (const value of (error[1] ?? error[2]!).matchAll(SNAKE_VALUE)) found.set(value[1]!, found.get(value[1]!) ?? "reported");
      }
    }
  }
  return found;
}

function isWorded(code: string, how: "typed" | "reported"): boolean {
  const evidence = how === "typed" ? { reason: code } : { reason: "connector_reported_failed", connector_error: { message: code } };
  const cause = resolveSyncCause(evidence, "Example");
  // A reported reason DataConnect has no words for still carries a worded stop ("doesn't recognise"), but names its reason.
  return cause.known && cause.unrecognised !== true;
}

test("every stop reason in the tests and fixtures is worded or listed as deliberately unknown", () => {
  const used = reasonsInUse();
  assert.ok(used.has("connector_reported_failed") && used.has("jellyfin_auth_failed"), "the scan finds the known reasons, so it reads the right files");
  const unlisted = [...used].filter(([code, how]) => !isWorded(code, how) && !(code in DELIBERATELY_UNKNOWN)).map(([code]) => code);
  assert.deepEqual(unlisted, [], "word each new reason in reference-implementation/lib/sync-cause.ts, or list it in DELIBERATELY_UNKNOWN with why");
  const stale = Object.keys(DELIBERATELY_UNKNOWN).filter((code) => !used.has(code));
  assert.deepEqual(stale, [], "drop reasons from DELIBERATELY_UNKNOWN once no test uses them");
  const worded = Object.keys(DELIBERATELY_UNKNOWN).filter((code) => { const how = used.get(code); return how !== undefined && isWorded(code, how); });
  assert.deepEqual(worded, [], "a reason that now has words does not belong in DELIBERATELY_UNKNOWN");
});

test("the guard reads a new reason as unlisted", () => {
  assert.equal(isWorded("a_reason_nobody_wrote_words_for", "reported"), false);
  assert.equal(isWorded("a_reason_nobody_wrote_words_for", "typed"), false);
  assert.equal(isWorded("jellyfin_auth_failed", "reported"), true);
});
