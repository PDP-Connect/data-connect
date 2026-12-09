// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_SRC = join(HERE, "..", "..", "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

// Words a person reads, in a string or in JSX text. Code comments and identifiers (`window.location.reload`) are not these.
const TELLS_TO_RELOAD = /\b(?:reload|refresh)(?:ing)?\b(?: (?:this|the) (?:page|catalog))?(?:(?: to| and| before)\b|\.(?!current))|>\s*(?:Reload|Refresh)\s*<|^\s*(?:Reload|Refresh)\s*$/i;
const COMMENT = /^\s*(?:\/\/|\*|\/\*|import )/;
// Not pages a person reads as instructions: a lost GPU context in the in-browser model needs a new page and has no in-page
// retry (lib/ask/engine/engine-model.ts), and "Reload" on a developer-only local source reloads that source, not the page.
const NOT_PAGE_INSTRUCTIONS = ["lib/ask/engine/engine-model.ts", "app/(console)/sources/add/local-connector-sources-panel.tsx"];

test("no page text tells a person to reload or refresh; a retry by hand is a Try again button", () => {
  const found: string[] = [];
  for (const file of sourceFiles(CONSOLE_SRC)) {
    if (NOT_PAGE_INSTRUCTIONS.some((known) => file.endsWith(known))) continue;
    readFileSync(file, "utf8").split("\n").forEach((line, index) => {
      if (COMMENT.test(line) || /router\.refresh|location\.reload|revalidate|"reload"|\/reload/.test(line)) return;
      // The pre-script fallback deliberately performs a document reload.
      if (file.endsWith("/components/bounded-loading.tsx") && line.includes('data-console-reload="" href="">Reload</a>')) return;
      if (TELLS_TO_RELOAD.test(line)) found.push(`${file.slice(CONSOLE_SRC.length + 1)}:${index + 1}`);
    });
  }
  assert.deepEqual(found, [], "these lines tell a person to reload or refresh");
});
