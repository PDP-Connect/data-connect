// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";

const LOOPBACK_PREFIX = "postgresql://postgres:pw@127.0.0.1:55447/";
const testDir = dirname(fileURLToPath(import.meta.url));

test("PostgreSQL test address set and valid: it is returned, so the PostgreSQL tests run", () => {
  const direct = `${LOOPBACK_PREFIX}pdpp_test`;
  // Matches deriveDedicatedPostgresDbNameForFile's real three-part shape:
  // <file-derived base, capped at 38 chars>_<8-hex-char runnerId>_<base-36 counter>.
  const runnerDerived = `${LOOPBACK_PREFIX}pdpp_test_connector_summary_stream_facts_monoton_b36787e3_1`;

  assert.equal(dedicatedPostgresTestUrl(direct), direct);
  assert.equal(dedicatedPostgresTestUrl(runnerDerived), runnerDerived);
});

test("PostgreSQL test address set but rejected: it throws and names the rule it broke, never skips", () => {
  const rejected: [string, RegExp][] = [
    ["postgres://postgres:pw@127.0.0.1:55447/pdpp_test", /scheme must be postgresql:\/\/ \(got postgres:\/\/\)/],
    ["postgresql://postgres:pw@127.0.0.1:5432/pdpp_test", /port must be 55447 \(got 5432\)/],
    ["postgresql://postgres:pw@localhost:55447/pdpp_test", /host must be 127\.0\.0\.1/],
    ["postgresql://postgres:pw@192.0.2.1:55447/pdpp_test", /host must be 127\.0\.0\.1/],
    ["postgresql://admin:pw@127.0.0.1:55447/pdpp_test", /user must be postgres/],
    [`${LOOPBACK_PREFIX}postgres`, /database must be pdpp_test or a per-file/],
    [`${LOOPBACK_PREFIX}pdpp%5Ftest`, /database must be pdpp_test or a per-file/],
    [`${LOOPBACK_PREFIX}pdpp_test_unbounded_name_without_runner_counter`, /database must be pdpp_test or a per-file/],
    [`${LOOPBACK_PREFIX}pdpp_test?host=192.0.2.1`, /no query string or fragment/],
    [`${LOOPBACK_PREFIX}pdpp_test?host=%2Fvar%2Frun%2Fpostgresql`, /no query string or fragment/],
    [`${LOOPBACK_PREFIX}pdpp_test?port=5432`, /no query string or fragment/],
    [`${LOOPBACK_PREFIX}pdpp_test?user=not_postgres`, /no query string or fragment/],
    [`${LOOPBACK_PREFIX}pdpp_test?database=not_pdpp_test`, /no query string or fragment/],
    [`${LOOPBACK_PREFIX}pdpp_test#not-a-dedicated-target`, /no query string or fragment/],
    ["not a url", /it is not a URL/],
  ];
  for (const [candidate, rule] of rejected) {
    assert.throws(
      () => dedicatedPostgresTestUrl(candidate),
      (error: unknown) => {
        const message = (error as Error).message;
        return rule.test(message) && message.startsWith("PDPP_TEST_POSTGRES_URL is set but") && !message.includes("pw@");
      },
      candidate
    );
  }
  assert.throws(
    () => dedicatedPostgresTestUrl("postgres://x@127.0.0.1:55447/pdpp_test", "PDPP_TEST_POSTGRES_RESTORE_URL"),
    /^Error: PDPP_TEST_POSTGRES_RESTORE_URL is set but/
  );
});

test("PostgreSQL test address not set: null, so the PostgreSQL tests skip", () => {
  assert.equal(dedicatedPostgresTestUrl(undefined), null);
  assert.throws(() => dedicatedPostgresTestUrl(""), /PDPP_TEST_POSTGRES_URL is set.*address is blank/);
  assert.throws(() => dedicatedPostgresTestUrl("  "), /address is blank/);
});

// The three cases as a PostgreSQL test file meets them: the file loads the
// address through this helper at its top level.
function runPostgresTestFile(address: string | undefined) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // A child started inside a test run would otherwise act as that run's worker and report nothing.
  delete env.NODE_TEST_CONTEXT;
  env.PDPP_TEST_POSTGRES_URL = address;
  if (address === undefined) {
      delete env.PDPP_TEST_POSTGRES_URL;
  }
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "--test", join(testDir, "acknowledged-loss-store-postgres.test.ts")],
    { encoding: "utf8", env }
  );
}

test("a PostgreSQL test file fails on a rejected address and skips when none is set", () => {
  const rejected = runPostgresTestFile("postgres://postgres:pw@127.0.0.1:55447/pdpp_test");
  assert.notEqual(rejected.status, 0, "a rejected address must not pass");
  assert.match(`${rejected.stdout}${rejected.stderr}`, /scheme must be postgresql:\/\/ \(got postgres:\/\/\)/);

  const unset = runPostgresTestFile(undefined);
  assert.equal(unset.status, 0, `${unset.stdout}${unset.stderr}`);
  assert.match(unset.stdout, /skipped: PDPP_TEST_POSTGRES_URL unset|# SKIP|skipped 1/i);
});

const testUrlVariables = new Set(["PDPP_TEST_POSTGRES_URL", "PDPP_TEST_POSTGRES_RESTORE_URL"]);

test("test code reads configured PostgreSQL URLs only through the guarded module", () => {
  const violations: string[] = [];
  for (const file of globSync("**/*.{js,mjs,cjs,ts,mts,cts}", { cwd: testDir, exclude: ["node_modules"] })) {
    if (file === "helpers/postgres-test-urls.ts") continue;
    const text = readFileSync(join(testDir, file), "utf8");
    if (![...testUrlVariables].some((variable) => text.includes(variable))) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      let key: ts.Node | undefined;
      if (ts.isPropertyAccessExpression(node)) key = node.name;
      if (ts.isElementAccessExpression(node)) key = node.argumentExpression;
      if (ts.isBindingElement(node)) key = node.propertyName ?? node.name;
      if (key && (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && testUrlVariables.has(key.text)) {
        const parent = node.parent;
        const setsChildEnv = ts.isDeleteExpression(parent) ||
          (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken);
        if (!setsChildEnv) {
          const { line } = source.getLineAndCharacterOfPosition(key.getStart(source));
          violations.push(`${file}:${line + 1} reads ${key.text}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.deepEqual(violations, [], "Import the admitted URL from helpers/postgres-test-urls.ts");
});
