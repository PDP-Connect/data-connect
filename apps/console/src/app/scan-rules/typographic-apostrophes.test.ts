// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { defineScanRule, REPO_ROOT, scopeFiles } from "../../lib/source-scan.ts";
import { rule, straightApostropheViolations } from "./typographic-apostrophes.rule.ts";

defineScanRule(rule);

const file = "apps/console/src/app/(console)/settings/example.tsx";

test("source: typographic-apostrophes flags a keyboard apostrophe or quote in a sentence, in a string, a template piece, a JSX text and an entity", () => {
  for (const source of [
    'const text = "DataConnect couldn\'t reach the server.";',
    "const text = 'Apps you\\'ve allowed keep their access.';",
    "const text = `${name} didn't accept the key.`;",
    "const view = <p>Turn it off. You're using this address now.</p>;",
    "const view = <p>That password isn&apos;t right.</p>;",
    'const text = "go to Settings, My Account, \'Download or Delete Your Account\' and wait";',
    'const text = `Type the code, or press "I typed it" again`;',
    'const text = "Can\'t collect";',
    "const text = `Remove ${name}'s access?`;",
  ]) assert.ok(rule.violations(source, file).length, source);
});

test("source: typographic-apostrophes leaves typeset sentences and text read as code alone", () => {
  for (const source of [
    "const text = \"DataConnect couldn’t reach the server.\";",
    "const text = `Press “I typed it” again`;",
    "const view = <p>You’re using this address now.</p>;",
    // One word is not a sentence; selectors, paths, expressions and addresses are code.
    "const text = \"don't\";",
    "const selector = \"a[href='x'] span\";",
    "const check = \"state === 'on' && ready\";",
    "const pattern = \"it's /not/ prose =>\";",
    "const address = \"see https://example.test/it's here\";",
    "const key = \"user's-id\";",
  ]) assert.deepEqual(rule.violations(source, file), [], source);
});

test("source: no person-facing string in apps/console/src uses a straight apostrophe", () => {
  const allowlist: ReadonlySet<string> = new Set();
  const breaking = scopeFiles({ scope: ["apps/console/src"] })
    .filter((file) => !allowlist.has(file))
    .flatMap((file) =>
      straightApostropheViolations(readFileSync(join(REPO_ROOT, file), "utf8"), file).map((found) => `${file} ${found}`),
    );
  assert.deepEqual(breaking, []);
});
