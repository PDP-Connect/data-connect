// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  connectErrorWords,
  CREDENTIAL_STORAGE_NOT_READY,
  PAGE_LOST_CONTACT,
  SECURE_BROWSER_BUSY,
  SOURCE_NOT_BROWSER_SETUP,
} from "./connect-error-words.ts";

test("a server message that echoes a typed key never reaches the words", () => {
  for (const raw of ["Invalid key sk-live-abc123", "sk-live-abc123 is not valid", "Failed to fetch sk-live-abc123"]) {
    assert.doesNotMatch(connectErrorWords(raw), /sk-live-abc123/);
  }
  assert.equal(connectErrorWords("Invalid key sk-live-abc123"), "The service did not accept what was entered. Check it and try again.");
  assert.equal(connectErrorWords("kaboom sk-live-abc123"), "Something went wrong.");
});

test("a server that cannot keep sign-in details says why", () => {
  for (const raw of [CREDENTIAL_STORAGE_NOT_READY, "Configure the instance-level credential key provider before entering a provider credential."]) {
    assert.equal(connectErrorWords(raw), "This server cannot save sign-in details yet, because its encryption key is not set up.");
  }
});

test("the connect form fold renders the authored words, not the server message", () => {
  const parts = readFileSync(new URL("../sources/add/connect-parts.tsx", import.meta.url), "utf8");
  assert.match(parts, /connectErrorWords\(message\)/);
  assert.doesNotMatch(parts, /message\.replaceAll/);
});

/** Each sentence with the files that show it (paths from this folder). Each file takes the sentence from the home by name; none writes it again. */
const SHARED: ReadonlyArray<readonly [string, string, readonly string[]]> = [
  ["SECURE_BROWSER_BUSY", SECURE_BROWSER_BUSY, ["../connect/browser-session/[connectorId]/launch/launch-result.ts", "../connect/flow-preview.ts"]],
  [
    "SOURCE_NOT_BROWSER_SETUP",
    SOURCE_NOT_BROWSER_SETUP,
    ["../connect/browser-session/[connectorId]/launch/recover/route.ts", "../connect/browser-session/[connectorId]/launch/start/route.ts"],
  ],
  [
    "CREDENTIAL_STORAGE_NOT_READY",
    CREDENTIAL_STORAGE_NOT_READY,
    ["../connect/browser-session/[connectorId]/start/route.ts", "../connect/static-secret/[connectorId]/actions.ts"],
  ],
  ["PAGE_LOST_CONTACT", PAGE_LOST_CONTACT, ["../connect/browser-session/[connectorId]/launch/launch-panel.tsx", "../sync-history/[runId]/stream/page.tsx"]],
];

for (const [name, text, files] of SHARED) {
  test(`source: ${name} is the text every connect screen shows, so a hand edit of one is caught`, () => {
    for (const file of files) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      assert.ok(source.includes(name), `${file} no longer takes ${name} from the home`);
      assert.ok(!source.includes(text), `${file} writes "${text}" again instead of using ${name}`);
    }
  });
}
