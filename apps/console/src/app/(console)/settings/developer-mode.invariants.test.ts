// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { NAV_GROUPS } from "@pdpp/brand-react/navigation";
import { EARLY_FEATURES_OFF, returnedEarlyFeatures } from "../lib/early-feature-flags.ts";
import { isConnectorTierShownInAdd } from "../lib/source-setup-development.ts";

test("Add uses the existing single tier rule with the server's developmentSources flag", () => {
  const on = returnedEarlyFeatures({ ...EARLY_FEATURES_OFF, developmentSources: true }).developmentSources;
  assert.equal(isConnectorTierShownInAdd("development", EARLY_FEATURES_OFF.developmentSources), false);
  assert.equal(isConnectorTierShownInAdd("development", on), true);
  for (const tier of ["supported", "preview"] as const) assert.equal(isConnectorTierShownInAdd(tier, EARLY_FEATURES_OFF.developmentSources), true);
  assert.equal(isConnectorTierShownInAdd("unknown", on), false);
  assert.throws(() => returnedEarlyFeatures({ chat: true }), /Invalid early features/);
});
test("the old browser flag is gone and a failed read cannot appear as a saved setting", async () => {
  const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
  const [tier, panel, setting, page] = await Promise.all([
    read("../lib/source-setup-development.ts"), read("../sources/add/local-connector-sources-panel.tsx"),
    read("./early-feature-rows.tsx"), read("./page.tsx"),
  ]);
  assert.doesNotMatch(tier, /getDeveloperModeSnapshot|subscribeToDeveloperMode|setDeveloperMode/);
  assert.match(panel, /useDevelopmentSources\(\)/);
  assert.match(setting, /Could not check/);
  assert.match(setting, /Only a server admin/);
  assert.match(page, /<EarlyFeatureRows canManage=/);
  const settings = NAV_GROUPS.flatMap(({ items }) => items).find(({ href }) => href === "/settings");
  assert.ok(settings);
  assert.equal(settings.label, "Settings");
  assert.equal(settings.icon, "settings");
  assert.ok(settings.children?.length);
});
