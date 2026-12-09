// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./apostrophes.rule.ts";

const file = "apps/console/src/app/(console)/settings/example.tsx";
defineScanRule(rule);

const straight = "'";
const curly = "’";

test("source: apostrophes: a straight apostrophe inside a word of copy is reported", () => {
  for (const source of [
    `export const NOTICE = "Couldn${straight}t load this page.";`,
    `export const Notice = () => <p>DataConnect${straight}s own sync was set up.</p>;`,
    `export const Button = () => <button>Don${straight}t allow</button>;`,
    `export const label = \`\${name}${straight}s access\`;`,
    `export const Field = () => <input title="Can${straight}t be empty" />;`,
    `export const NOTICE = \`That password isn${straight}t right. \${hint}\`;`,
  ]) {
    assert.equal(rule.violations(source, file).length, 1, source);
  }
});

test("source: apostrophes: the curly apostrophe, quotes around a value, code and comments are not reported", () => {
  for (const source of [
    `export const NOTICE = "Couldn${curly}t load this page.";`,
    `export const Notice = () => <p>DataConnect${curly}s own sync was set up.</p>;`,
    `export const label = \`\${name}${curly}s access\`;`,
    `export const pick = "Choose ${straight}Steam${straight} to continue.";`,
    `export const selector = "a[href=${straight}x${straight}]";`,
    `export const sql = "select * from t where name = ${straight}abc${straight}";`,
    `export const empty = "${straight}";`,
    `// Don${straight}t say this; it${straight}s a comment.\nexport const a = 1;`,
    `/* Can${straight}t */ export const b = 2;`,
    `export const pattern = /don${straight}t/u;`,
    `export const key = obj[${straight}name${straight}];`,
  ]) {
    assert.deepEqual(rule.violations(source, file), [], source);
  }
});

test("source: apostrophes: sample-data files are not read, and each finding names its line", () => {
  const source = `export const NOTICE = "Couldn${straight}t load this page.";`;
  assert.deepEqual(rule.violations(source, "apps/console/src/app/(console)/settings/practice.ts"), []);
  assert.deepEqual(rule.violations(source, "apps/console/src/app/(console)/settings/home.scene.tsx"), []);
  const [finding] = rule.violations(`const a = 1;\n\nexport const NOTICE = "Couldn${straight}t load.";`, file);
  assert.match(finding ?? "", /^line 3: "Couldn't load\." \(use ’\)$/u);
});
