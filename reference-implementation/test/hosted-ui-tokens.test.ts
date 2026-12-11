// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildHostedUiTokensCss, HOSTED_UI_TOKENS_OUTPUT } from "../scripts/generate-hosted-ui-tokens.ts";
import { HOSTED_UI_CSS } from "../server/hosted-ui.ts";

test("the server pages' tokens are generated from the console's current token files", () => {
  assert.equal(
    readFileSync(HOSTED_UI_TOKENS_OUTPUT, "utf8"),
    buildHostedUiTokensCss(),
    "server/hosted-ui-tokens.generated.css is out of date: run npm --prefix reference-implementation run refresh:hosted-ui-tokens"
  );
});

test("the server stylesheet carries the console's palette and sets no colour of its own", () => {
  const consoleTokens = readFileSync(new URL("../../apps/console/src/styles/ink-carbon.css", import.meta.url), "utf8");
  for (const name of ["--background", "--foreground", "--primary", "--border", "--control-border", "--radius"]) {
    const value = new RegExp(`\\n\\s*${name}: ([^;]+);`).exec(consoleTokens)?.[1];
    assert.ok(value, `console declares ${name}`);
    assert.ok(HOSTED_UI_CSS.includes(`${name}: ${value};`), `server stylesheet carries the console's ${name}`);
  }
  const generated = readFileSync(HOSTED_UI_TOKENS_OUTPUT, "utf8");
  const handSet = HOSTED_UI_CSS.replace(generated, "").match(/^\s*--[\w-]+:\s*oklch\([^;]*;/gmu) ?? [];
  assert.deepEqual(handSet, [], "no colour token is hand-set in hosted-ui.ts");
});
