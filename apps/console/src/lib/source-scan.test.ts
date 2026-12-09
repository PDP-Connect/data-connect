// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { ALLOWLIST_DIR, allowlistEntries, areaOf, checkScanRule, matchLines, type ScanRule, withoutComments } from "./source-scan.ts";

const C = "apps/console/src/app/(console)/";

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "source-scan-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

const RULE: ScanRule = {
  exempt: { [`${C}lib/home.ts`]: "the home of the phrase" },
  rule: "shouting",
  scope: ["apps/console/src"],
  violations: (source) => matchLines(withoutComments(source), /"LOUD"/),
};

test("areaOf picks the longest matching folder", () => {
  assert.equal(areaOf(`${C}lib/ref-client.ts`), "lib");
  assert.equal(areaOf(`${C}sources/[connector]/source-page.tsx`), "sources");
  assert.equal(areaOf(`${C}page.tsx`), "home-components");
  assert.equal(areaOf("apps/console/src/app/consent/page.tsx"), "apps-connect");
  assert.equal(areaOf("apps/console/src/components/ask/ask-thread.tsx"), "ask-devices");
  assert.equal(areaOf("apps/console/src/lib/ask/harness/memory.ts"), "ask-devices");
  assert.equal(areaOf("reference-implementation/vendor/display/src/time/timestamp.ts"), "vendor-server");
  assert.throws(() => areaOf("e2e/scenes/shoot.ts"), /in no area/);
});

test("a breaking file that is neither listed nor exempt is reported with what breaks it", (t) => {
  const root = tree({
    [`${C}lib/home.ts`]: 'export const word = "LOUD";\n',
    [`${C}sources/page.tsx`]: 'const a = 1;\nconst b = "LOUD";\n',
    [`${C}sources/page.test.tsx`]: 'const b = "LOUD";\n',
    [`${C}sources/quiet.ts`]: '// "LOUD" in a comment only\nconst url = "https://x";\n',
  });
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const result = checkScanRule(RULE, root);
  assert.deepEqual([...result.unlisted], [[`${C}sources/page.tsx`, ['line 2: "LOUD"']]]);
  assert.ok(!result.scanned.includes(`${C}sources/page.test.tsx`), "test files are not read");
});

test("a listed file passes while it breaks the rule; once fixed or gone it is stale, not a failure", (t) => {
  const root = tree({
    [`${ALLOWLIST_DIR}/shouting/sources.txt`]: `# debt moved in step 1\n${C}sources/page.tsx\n${C}sources/fixed.ts\n`,
    [`${C}sources/fixed.ts`]: "const quiet = 1;\n",
    [`${C}sources/page.tsx`]: 'const b = "LOUD";\n',
  });
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const result = checkScanRule(RULE, root);
  assert.equal(result.unlisted.size, 0);
  assert.deepEqual(result.stale, [`${C}sources/fixed.ts`]);
  assert.deepEqual(allowlistEntries(root), [`shouting/sources.txt: ${C}sources/fixed.ts`, `shouting/sources.txt: ${C}sources/page.tsx`]);
});

test("a file listed in another area's list, a missing file and a missing exemption are reported", (t) => {
  const root = tree({
    [`${ALLOWLIST_DIR}/shouting/lib.txt`]: `${C}sources/page.tsx\n${C}lib/gone.ts\n`,
    [`${C}sources/page.tsx`]: 'const b = "LOUD";\n',
  });
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const result = checkScanRule(RULE, root);
  assert.deepEqual(result.misplaced, [`${C}sources/page.tsx (listed in lib.txt, belongs in sources.txt)`]);
  assert.deepEqual(result.gone, [`${C}lib/gone.ts`]);
  assert.deepEqual(result.missingExempt, [`${C}lib/home.ts`]);
});

const SHRINK: ScanRule = { ...RULE, ratchet: "shrink-only", rule: "shrinking" };

test("a shrink-only list fails when a listed file breaks in more places, and not when it breaks in fewer", (t) => {
  const root = tree({
    [`${ALLOWLIST_DIR}/shrinking/sources.txt`]: `${C}sources/more.tsx 1\n${C}sources/fewer.tsx 3\n`,
    [`${C}sources/more.tsx`]: 'const a = "LOUD";\nconst b = "LOUD";\n',
    [`${C}sources/fewer.tsx`]: 'const a = "LOUD";\n',
  });
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const result = checkScanRule(SHRINK, root);
  assert.deepEqual([...result.grown.keys()], [`${C}sources/more.tsx`]);
  assert.equal(result.grown.get(`${C}sources/more.tsx`)?.was, 1);
  assert.equal(result.unlisted.size, 0);
});

test("a shrink-only list needs a count on each line that still breaks", (t) => {
  const root = tree({
    [`${ALLOWLIST_DIR}/shrinking/sources.txt`]: `${C}sources/page.tsx\n`,
    [`${C}sources/page.tsx`]: 'const a = "LOUD";\n',
  });
  t.after(() => rmSync(root, { force: true, recursive: true }));
  assert.throws(() => checkScanRule(SHRINK, root), /without a count/);
});

test("allowlistEntries skips the rules it is told to", (t) => {
  const root = tree({
    [`${ALLOWLIST_DIR}/shrinking/sources.txt`]: `${C}sources/page.tsx 2\n`,
    [`${ALLOWLIST_DIR}/shouting/sources.txt`]: `${C}sources/other.tsx\n`,
  });
  t.after(() => rmSync(root, { force: true, recursive: true }));
  assert.deepEqual(allowlistEntries(root, new Set(["shrinking"])), [`shouting/sources.txt: ${C}sources/other.tsx`]);
});

test("an allowlist named for no area, or a path listed twice, is refused", (t) => {
  const root = tree({ [`${ALLOWLIST_DIR}/shouting/elsewhere.txt`]: "x\n" });
  t.after(() => rmSync(root, { force: true, recursive: true }));
  assert.throws(() => checkScanRule(RULE, root), /not an area/);
  const twice = tree({
    [`${ALLOWLIST_DIR}/shouting/lib.txt`]: `${C}sources/page.tsx\n`,
    [`${ALLOWLIST_DIR}/shouting/sources.txt`]: `${C}sources/page.tsx\n`,
  });
  t.after(() => rmSync(twice, { force: true, recursive: true }));
  assert.throws(() => checkScanRule(RULE, twice), /listed twice/);
});

test("withoutComments blanks comments, keeps strings and line numbers, and bounds a stray apostrophe to its line", () => {
  const source = [
    'const url = "https://example.com"; // trailing',
    "/* block",
    "   comment */ const x = 1;",
    "<p>Don't</p>",
    "// gone",
    "const y = `a // kept`;",
  ].join("\n");
  const out = withoutComments(source);
  assert.equal(out.split("\n").length, 6);
  assert.match(out, /https:\/\/example\.com/);
  assert.doesNotMatch(out, /trailing|block|gone/);
  assert.match(out, /const x = 1;/);
  assert.match(out, /a \/\/ kept/);
});
