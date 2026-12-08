// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import type { ScanRule } from "../../lib/source-scan.ts";
import { REPO_ROOT, scopeFiles, withoutComments } from "../../lib/source-scan.ts";

/**
 * A sentence the app shows must be written in one file. When the same sentence literal sits in two
 * production files, a wording fix reaches one screen and not the other. The home of a sentence is a
 * `*-words.ts` or `check-names.ts` file (listed in `exempt`); every other file imports the constant.
 *
 * A sentence literal is a string or template literal of 4+ words that starts with a capital and ends
 * in `.`, `?` or `!`. In a `.tsx` file the text between JSX tags counts the same way, so a sentence
 * typed straight into a screen is found too. Comments are not read. Files whose name contains `demo`, `practice`, `fixture`,
 * `story` or `scene` show sample copy on purpose, so they are left out of the index and the scan.
 */

const SCOPE = [
  "apps/console/src",
  "reference-implementation/vendor/operator-ui/src",
  "reference-implementation/vendor/display/src",
];
const SAMPLE_FILE = /demo|practice|fixture|story|scene/iu;
const SENTENCE = /^[A-Z][^\n]*[.?!]$/u;
const MIN_WORDS = 4;

const C = "apps/console/src/app/(console)/";

/** The string and template literals of already comment-free source, each with its 1-based line. */
function literals(clean: string): Array<{ text: string; line: number }> {
  const found: Array<{ text: string; line: number }> = [];
  let line = 1;
  for (let index = 0; index < clean.length; index += 1) {
    const char = clean[index] as string;
    if (char === "\n") {
      line += 1;
    }
    if (char !== '"' && char !== "'" && char !== "`") {
      continue;
    }
    const startLine = line;
    let text = "";
    let closed = false;
    for (index += 1; index < clean.length; index += 1) {
      const inner = clean[index] as string;
      if (inner === "\\") {
        text += clean[index + 1] ?? "";
        index += 1;
      } else if (inner === char) {
        closed = true;
        break;
      } else if (inner === "\n" && char !== "`") {
        break;
      } else {
        if (inner === "\n") {
          line += 1;
        }
        text += inner;
      }
    }
    if (closed) {
      found.push({ line: startLine, text });
    }
  }
  return found;
}

/** The text between JSX tags of a `.tsx` file, each with the 1-based line where its words start. */
function jsxTexts(source: string, file: string): Array<{ text: string; line: number }> {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: Array<{ text: string; line: number }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      const lead = node.getFullText().length - node.getFullText().trimStart().length;
      found.push({
        line: parsed.getLineAndCharacterOfPosition(node.getFullStart() + lead).line + 1,
        text: node.getText(),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return found;
}

function sentencesIn(source: string, file: string): Array<{ text: string; line: number }> {
  const all = literals(withoutComments(source));
  if (file.endsWith(".tsx")) {
    all.push(...jsxTexts(source, file));
  }
  return all
    .map(({ text, line }) => ({ line, text: text.replace(/\s+/gu, " ").trim() }))
    .filter(({ text }) => SENTENCE.test(text) && text.split(" ").length >= MIN_WORDS);
}

let index: Map<string, string[]> | null = null;

/** Sentence -> the production files that hold it, built once over the whole scope. */
function sentenceIndex(): Map<string, string[]> {
  if (index) {
    return index;
  }
  const built = new Map<string, string[]>();
  for (const file of scopeFiles({ scope: SCOPE })) {
    if (SAMPLE_FILE.test(file.split("/").pop() ?? "")) {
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

export const rule: ScanRule = {
  rule: "dup-sentences",
  scope: SCOPE,
  violations: (source, file) => {
    if (SAMPLE_FILE.test(file.split("/").pop() ?? "")) {
      return [];
    }
    const known = sentenceIndex();
    const reported = new Set<string>();
    const found: string[] = [];
    for (const { text, line } of sentencesIn(source, file)) {
      const others = (known.get(text) ?? []).filter((other) => other !== file);
      if (others.length === 0 || reported.has(text)) {
        continue;
      }
      reported.add(text);
      found.push(`line ${line}: "${text.slice(0, 80)}" (also in ${others.slice(0, 3).join(", ")})`);
    }
    return found;
  },
  exempt: {
    [`${C}settings/sign-out-words.ts`]: "the home of the sign-out sentences",
    [`${C}settings/recovery-key-words.ts`]: "the home of the recovery key sentences",
    [`${C}deployment/check-names.ts`]: "the home of the server check names",
    [`${C}lib/connect-error-words.ts`]: "the home of the connect error sentences",
    [`${C}syncs/[runId]/stream/browser-trouble-words.ts`]:
      "the home of the sentences about a browser that cannot be reached",
    "apps/console/src/lib/ask/harness/failure-words.ts": "the home of the sentences about a failed Ask answer",
  },
};
