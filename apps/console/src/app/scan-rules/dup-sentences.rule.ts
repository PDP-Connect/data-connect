// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import type { ScanRule } from "../../lib/source-scan.ts";
import { REPO_ROOT, scopeFiles } from "../../lib/source-scan.ts";
import { COULD_NOT_BE_LOADED } from "../(console)/components/load-failure-words.ts";

/**
 * A sentence the app shows must be written in one file. When the same sentence literal sits in two
 * production files, a wording fix reaches one screen and not the other. The home of a sentence is a
 * `*-words.ts` or `check-names.ts` file (listed in `exempt`); every other file imports the constant.
 *
 * A sentence literal is a string or template literal of 4+ words that starts with a capital and ends
 * in `.`, `?` or `!`. In a `.tsx` file the text between JSX tags counts the same way, so a sentence
 * typed straight into a screen is found too. Comments are not read. Files with a `demo`, `practice`, `fixture`,
 * `story` or `scene` filename marker show sample copy on purpose, so they are left out of the index and the scan.
 */

const SCOPE = [
  "apps/console/src",
  "reference-implementation/vendor/operator-ui/src",
  "reference-implementation/vendor/display/src",
];
const SAMPLE_MARKER = /(?:^|[._-])(?:demo|practice|fixture|story|scene)(?:[._-]|$)/iu;
function isSampleFile(file: string): boolean {
  const basename = file.split("/").pop() ?? "";
  return SAMPLE_MARKER.test(basename.replace(/([a-z\d])([A-Z])/gu, "$1-$2"));
}
const SENTENCE = /^[A-Z][^\n]*[.?!]$/u;
const MIN_WORDS = 4;

const C = "apps/console/src/app/(console)/";
const LOAD_FAILURE_HOME = `${C}components/load-failure-words.ts`;

/** Read syntax rather than quote characters: regex literals and comments are not sentences. */
function sentencesIn(source: string, file: string): Array<{ text: string; line: number }> {
  const parsed = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    false,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const found: Array<{ text: string; line: number }> = [];

  function add(raw: string, position: number): void {
    const text = raw.replace(/\s+/gu, " ").trim();
    if (text === COULD_NOT_BE_LOADED || text.startsWith(`${COULD_NOT_BE_LOADED} `)) {
      found.push({ text: COULD_NOT_BE_LOADED, line: parsed.getLineAndCharacterOfPosition(position).line + 1 });
    } else if (SENTENCE.test(text) && text.split(" ").length >= MIN_WORDS) {
      found.push({ text, line: parsed.getLineAndCharacterOfPosition(position).line + 1 });
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      add(node.text, node.getStart(parsed));
    } else if (ts.isTemplateExpression(node)) {
      // Preserve interpolation text so two equal authored templates still match.
      add(node.getText(parsed).slice(1, -1), node.getStart(parsed));
    } else if (ts.isJsxText(node)) {
      const raw = node.getFullText(parsed);
      add(raw, node.getFullStart() + raw.length - raw.trimStart().length);
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return found;
}

let index: Map<string, string[]> | null = null;

/** Sentence -> the production files that hold it, built once over the whole scope. */
function sentenceIndex(): Map<string, string[]> {
  if (index) {
    return index;
  }
  const built = new Map<string, string[]>();
  for (const file of scopeFiles({ scope: SCOPE })) {
    if (isSampleFile(file)) {
      continue;
    }
    for (const text of new Set(
      sentencesIn(readFileSync(join(REPO_ROOT, file), "utf8"), file).map((sentence) => sentence.text)
    )) {
      built.set(text, [...(built.get(text) ?? []), file]);
    }
  }
  index = built;
  return built;
}

function duplicates(source: string, file: string, loadFailureOnly = false): string[] {
  if (isSampleFile(file)) return [];
  const reported = new Set<string>();
  const found: string[] = [];
  for (const { text, line } of sentencesIn(source, file)) {
    if (loadFailureOnly && text !== COULD_NOT_BE_LOADED) continue;
    const others = text === COULD_NOT_BE_LOADED
      ? (file === LOAD_FAILURE_HOME ? [] : [LOAD_FAILURE_HOME])
      : (sentenceIndex().get(text) ?? []).filter((other) => other !== file);
    if (others.length === 0 || reported.has(text)) {
      continue;
    }
    reported.add(text);
    found.push(`line ${line}: "${text.slice(0, 80)}" (also in ${others.slice(0, 3).join(", ")})`);
  }
  return found;
}

export const rule: ScanRule = {
  rule: "dup-sentences",
  scope: SCOPE,
  violations: duplicates,
  // This sentence has moved to its home. A file's allowance for other sentences does not cover it.
  violationsInAllowlistedFile: (source, file) => duplicates(source, file, true),
  exempt: {
    [`${C}chat/ask-e2e-provider.ts`]:
      "scripted browser-test copy, loaded only by the explicit NEXT_PUBLIC_ASK_E2E build",
    [`${C}settings/sign-out-words.ts`]: "the home of the sign-out sentences",
    [`${C}settings/recovery-key-words.ts`]: "the home of the recovery key sentences",
    [LOAD_FAILURE_HOME]: "the home of the sentence for data that could not be read",
    [`${C}deployment/check-names.ts`]: "the home of the server check names",
    [`${C}lib/connect-error-words.ts`]: "the home of the connect error sentences",
    [`${C}syncs/[runId]/stream/browser-trouble-words.ts`]:
      "the home of the sentences about a browser that cannot be reached",
    "apps/console/src/lib/ask/harness/failure-words.ts": "the home of the sentences about a failed Ask answer",
  },
};
