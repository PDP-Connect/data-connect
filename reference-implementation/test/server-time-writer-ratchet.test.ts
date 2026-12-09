// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const unzonedClock = /\b(?:datetime\(\s*['"]now['"]\s*\)|localtimestamp\b|(?:now|clock_timestamp|statement_timestamp|transaction_timestamp)\(\)(?:\s+at\s+time\s+zone\s+'[^']+')?\s*\)?\s*::\s*text\b)/iu;

test("server timestamp writers do not turn SQL clocks into unzoned text", () => {
  const server = new URL("../server/", import.meta.url);
  const files = readdirSync(server, { encoding: "utf8", recursive: true }).filter((path) => /\.(?:ts|sql)$/u.test(path));
  const violations = files.flatMap((path) => {
    const lines = readFileSync(new URL(path, server), "utf8").split("\n");
    return lines.flatMap((line, index) => unzonedClock.test(line) ? [`${path}:${index + 1}`] : []);
  });
  assert.deepEqual(violations, []);
});
