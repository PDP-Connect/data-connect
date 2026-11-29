// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { actionEmphasis } from "./action-emphasis.ts";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("the needed action is filled; the optional button goes quiet only while something needs the person", () => {
  assert.deepEqual(actionEmphasis(true), { needed: "filled", optional: "quiet" });
  assert.deepEqual(actionEmphasis(false), { needed: "filled", optional: "filled" });
});

test("Today keeps its optional app link quiet; Data sources retains the button rule", () => {
  const home = read("../components/views/standing-overview.tsx");
  // First-answer fix brief: records take priority over connecting another app.
  assert.match(home, /<Link href=\{data.appsHref\}>Connect an app<\/Link>/);
  assert.doesNotMatch(home, /className=\{`\$\{OUTLINED_BUTTON\} col-start-2/);
  const list = read("../sources/sources-view.tsx");
  // round-4.md: only the first attention row is primary.
  assert.match(list, /primary=\{needsYou && index === 0\}/);
  assert.match(list, /const variant = primary \? "default" : "ghost"/);
  assert.match(read("../sources/page.tsx"), /actionEmphasis\(/);
});
