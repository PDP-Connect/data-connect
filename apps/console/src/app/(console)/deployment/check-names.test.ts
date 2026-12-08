// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CHECK_EMBEDDING_CACHE,
  CHECK_MCP_REFRESH_TOKEN_ADVERTISEMENT,
  CHECK_OWNER_PASSWORD_GATE,
  CHECK_REFERENCE_ORIGIN_ALIGNMENT,
  CHECK_STORAGE_BACKEND,
  STORAGE_CHECK_NAME,
} from "./check-names.ts";

const SERVER_CHECKS_SCREEN = "./server-checks.tsx";
const READINESS_ROWS = "../components/deployment-readiness-rows.ts";
const PLAIN_CHECKS = "./plain-checks.ts";

/** Each name with the files that write it today. The job that moves them to the home updates this table and the check. */
const NAMES: ReadonlyArray<readonly [string, string, readonly string[]]> = [
  ["CHECK_OWNER_PASSWORD_GATE", CHECK_OWNER_PASSWORD_GATE, [SERVER_CHECKS_SCREEN, READINESS_ROWS]],
  ["CHECK_REFERENCE_ORIGIN_ALIGNMENT", CHECK_REFERENCE_ORIGIN_ALIGNMENT, [SERVER_CHECKS_SCREEN, READINESS_ROWS]],
  ["CHECK_STORAGE_BACKEND", CHECK_STORAGE_BACKEND, [SERVER_CHECKS_SCREEN, READINESS_ROWS]],
  ["CHECK_EMBEDDING_CACHE", CHECK_EMBEDDING_CACHE, [SERVER_CHECKS_SCREEN, READINESS_ROWS]],
  ["CHECK_MCP_REFRESH_TOKEN_ADVERTISEMENT", CHECK_MCP_REFRESH_TOKEN_ADVERTISEMENT, [SERVER_CHECKS_SCREEN, READINESS_ROWS]],
  ["STORAGE_CHECK_NAME", STORAGE_CHECK_NAME, [SERVER_CHECKS_SCREEN, PLAIN_CHECKS]],
];

for (const [name, text, files] of NAMES) {
  test(`source: ${name} is the name every server check list writes, so a hand edit of one list is caught`, () => {
    for (const file of files) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      assert.ok(source.includes(`"${text}"`), `${file} no longer contains "${text}"`);
    }
  });
}
