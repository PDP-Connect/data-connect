// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

test("the account row uses all three choices and the shared System default", async () => {
  const appearance = await read("./appearance-setting.tsx");
  for (const label of ["System", "Light", "Dark"]) assert.ok(appearance.includes(`label: "${label}"`));
  assert.match(appearance, /@pdpp\/operator-ui\/components\/theme\/theme-provider/u, "the choice comes from the shared theme provider, whose default is System");
});
test("admin trouble reads remain behind the People page guard; legacy URLs preserve the supported query", async () => {
  const page = await read("./troubleshooting/page.tsx");
  const guard = await read("./admin-page-guard.ts");
  assert.match(guard, /if \(isInvitedPerson\(inventory\)\) notFound\(\)/);
  assert.ok(page.indexOf('await requireAdminConsolePage("/settings/troubleshooting")') >= 0);
  assert.ok(page.indexOf('await requireAdminConsolePage("/settings/troubleshooting")') < page.indexOf(" = getDatasetSummary()"));
  assert.match(page, /<RowGroup label="What is running">/);
  assert.match(await read("./troubleshooting/troubleshooting-checks.tsx"), /<RemoteAccessSetting[^>]*technical/);
  assert.match(page, /<RowGroup label="Measuring and rebuilding">/);
  assert.match(page, /projection\?\.computed_at/);
  const legacy = await read("./technical/page.tsx");
  assert.match(legacy, /\["demo", "error", "notice"\]/);
  assert.match(legacy, /\/settings\/troubleshooting\?/);
  // My sign-in does not open with a sentence that points back at itself.
  assert.doesNotMatch(await read("./password-and-sign-in/page.tsx"), /set in DataConnect, under Settings/);
});
