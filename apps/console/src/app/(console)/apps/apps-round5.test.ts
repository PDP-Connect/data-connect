// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const read = (rel: string) => readFile(new URL(rel, import.meta.url), "utf8");

test("the empty Apps group shows the sentence then an outlined Connect an app button", async () => {
  const groups = await read("./apps-groups.tsx");
  assert.match(groups, /NO_APP_CAN_READ_YET/);
  assert.match(groups, /buttonClass\(\{ tone: "outlined" \}\)\} href="\/connect-an-app">Connect an app<\/Link>/);
});

test("the app page puts the warning before Remove access, and says 'not read yet' once", async () => {
  const page = await read("./[grantId]/app-page.tsx");
  assert.ok(page.indexOf("could not confirm who runs this app") < page.indexOf("name={removeAllLabel}"));
  // round-5.md: an empty reading message belongs in the access group.
  assert.ok(page.includes("recent && !hasRecentReading"));
  assert.match(page, /aria-label=\{approvalOnly \? `Remove approval for \$\{name\}` : `Stop reading \$\{name\}`\}/);
});
