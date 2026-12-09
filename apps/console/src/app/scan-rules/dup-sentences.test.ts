// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { ALLOWLIST_DIR, checkScanRule, defineScanRule } from "../../lib/source-scan.ts";
import { COULD_NOT_BE_LOADED } from "../(console)/components/load-failure-words.ts";
import { SIGN_OUT_ALL_DEVICES_CONFIRM } from "../(console)/settings/sign-out-words.ts";
import { rule } from "./dup-sentences.rule.ts";

defineScanRule(rule);

const NEW_FILE = "apps/console/src/app/(console)/settings/new-screen.tsx";

test("the duplicate-sentence allowlist cannot hide the shared load-failure sentence, even with a retry instruction", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dup-sentences-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const page = "apps/console/src/app/(console)/webhooks/page.tsx";
  const technical = "apps/console/src/app/(console)/syncs/source-technical-overview.tsx";
  const oldCopy = `const confirm = "${SIGN_OUT_ALL_DEVICES_CONFIRM}";`;
  const files = {
    [`${ALLOWLIST_DIR}/dup-sentences/ask-devices.txt`]: `${page}\n`,
    [`${ALLOWLIST_DIR}/dup-sentences/syncs-history.txt`]: `${technical}\n`,
    [page]: `${oldCopy}\nexport const Notice = () => <p>${COULD_NOT_BE_LOADED}{" "}<a href="/webhooks">Try again</a>.</p>;`,
    [technical]: `export const Notice = () => <p>${COULD_NOT_BE_LOADED} Reload this page to try again</p>;`,
  };
  for (const [path, contents] of Object.entries(files)) {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, contents);
  }

  const { unlisted } = checkScanRule(rule, root);
  for (const file of [page, technical]) {
    const findings = unlisted.get(file) ?? [];
    assert.equal(findings.length, 1, file);
    assert.match(findings[0] as string, /"This could not be loaded\." .*load-failure-words\.ts/u);
  }
});

test("an unlisted file gets one shared-sentence finding, and an import is clean", () => {
  const source = `export const Notice = () => <p>${COULD_NOT_BE_LOADED} Reload this page to try again.</p>;`;
  assert.equal(rule.violations(source, NEW_FILE).length, 1);
  const imported = `import { COULD_NOT_BE_LOADED } from "../components/load-failure-words.ts";\nexport const Notice = () => <p>{COULD_NOT_BE_LOADED}</p>;`;
  assert.deepEqual(rule.violations(imported, NEW_FILE), []);
});

test("a sentence another production file already shows is reported, with where else it sits", () => {
  const found = rule.violations(`const ask = "${SIGN_OUT_ALL_DEVICES_CONFIRM}";`, NEW_FILE);
  assert.equal(found.length, 1);
  assert.match(found[0] as string, /Sign out all devices, including this one\?/u);
  assert.match(found[0] as string, /owner-sessions-setting\.tsx/u);
});

test("a template literal that repeats a known sentence is reported too", () => {
  assert.equal(rule.violations(`const ask = \`${SIGN_OUT_ALL_DEVICES_CONFIRM}\`;`, NEW_FILE).length, 1);
});

test("a screen that imports the sentence from its home is clean", () => {
  const clean = `import { SIGN_OUT_ALL_DEVICES_CONFIRM } from "./sign-out-words.ts";\nconst ask = SIGN_OUT_ALL_DEVICES_CONFIRM;`;
  assert.deepEqual(rule.violations(clean, NEW_FILE), []);
});

test("a sentence that no other file shows is clean", () => {
  assert.deepEqual(rule.violations(`const note = "This sentence is written nowhere else in the app.";`, NEW_FILE), []);
});

test("a sentence in a comment is not read", () => {
  assert.deepEqual(
    rule.violations(`// ${SIGN_OUT_ALL_DEVICES_CONFIRM}\n/* ${SIGN_OUT_ALL_DEVICES_CONFIRM} */`, NEW_FILE),
    []
  );
});

test("text that is not a sentence is not reported: under four words, no capital, no closing mark", () => {
  const source = [
    `const a = "Sign out the device.";`,
    `const b = "sign out the other devices? They will need to sign in again.";`,
    `const c = "Sign out the other devices? They will need to sign in again";`,
  ].join("\n");
  assert.deepEqual(rule.violations(source, NEW_FILE), []);
});

test("a demo, practice, fixture, story or scene file may repeat any sentence", () => {
  for (const name of [
    "sources-demo-data.ts",
    "app-practice-sources.ts",
    "real-gozar-shapes.fixture.ts",
    "intro.story.tsx",
    "empty-scene.tsx",
  ]) {
    assert.deepEqual(
      rule.violations(
        `const ask = "${SIGN_OUT_ALL_DEVICES_CONFIRM}";`,
        `apps/console/src/app/(console)/settings/${name}`
      ),
      [],
      name
    );
  }
});

test("a sentence repeated inside one file is not reported: the rule is about two files", () => {
  const source = `const a = "This sentence sits twice in only this one file.";\nconst b = "This sentence sits twice in only this one file.";`;
  assert.deepEqual(rule.violations(source, NEW_FILE), []);
});

test("each home is exempt, so the home may hold a sentence another file also writes", () => {
  assert.ok(Object.keys(rule.exempt ?? {}).length >= 4);
  assert.ok("apps/console/src/app/(console)/settings/sign-out-words.ts" in (rule.exempt ?? {}));
});

test("a sentence typed between JSX tags is reported when another file shows it", () => {
  const source = `export const Note = () => <p>\n  ${SIGN_OUT_ALL_DEVICES_CONFIRM}\n</p>;`;
  const found = rule.violations(source, NEW_FILE);
  assert.equal(found.length, 1);
  assert.match(found[0] as string, /^line 2:/u);
});

test("JSX text with an apostrophe is read as one sentence, not cut at the apostrophe", () => {
  const source = `export const Note = () => <p>We couldn't load this service's details. Try again.</p>;`;
  const found = rule.violations(source, NEW_FILE);
  assert.equal(found.length, 1);
  assert.match(found[0] as string, /"We couldn't load this service's details\. Try again\."/u);
  assert.match(found[0] as string, /reachability-errors\.ts/u);
});

test("JSX text that is not a sentence is clean: a short label, or words with no closing mark", () => {
  assert.deepEqual(rule.violations("export const A = () => <p>Sign out.</p>;", NEW_FILE), []);
  assert.deepEqual(rule.violations("export const A = () => <p>Sign out the other devices</p>;", NEW_FILE), []);
});

test("production history filenames are not treated as story samples", () => {
  const file = "apps/console/src/app/(console)/syncs/history-date-filter.tsx";
  assert.equal(rule.violations(`const note = "${SIGN_OUT_ALL_DEVICES_CONFIRM}";`, file).length, 1);
});

test("a regex quote does not consume a duplicate sentence literal later on the same line", () => {
  const source = `const pattern = /'/; const note = '${SIGN_OUT_ALL_DEVICES_CONFIRM}';`;
  assert.equal(rule.violations(source, NEW_FILE).length, 1);
});

test("a sentence-shaped quoted regex pattern is not app copy", () => {
  const source = `const pattern = /"${SIGN_OUT_ALL_DEVICES_CONFIRM}"/;`;
  assert.deepEqual(rule.violations(source, NEW_FILE), []);
});
