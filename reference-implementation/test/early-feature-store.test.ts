// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createEarlyFeatureStore, earlyFlags, parseEarlyFeatureChange } from "../server/early-feature-store.ts";

test("only Chat inherits an environment default; device collectors start off; a saved false wins", () => {
  assert.deepEqual(earlyFlags({}, false), {chat:false,developmentSources:false,deviceSources:false});
  assert.deepEqual(earlyFlags({}, true), {chat:true,developmentSources:false,deviceSources:false});
  assert.equal(earlyFlags({chat:false}, true).chat, false);
  assert.equal(parseEarlyFeatureChange({feature:"constructor",enabled:true}), null);
  assert.equal(parseEarlyFeatureChange({feature:"chat",enabled:true,extra:1}), null);
});
test("writes of different flags commute and survive a second store read", async () => {
  const folder = await mkdtemp(join(tmpdir(), "early-features-"));
  try {
    const path = join(folder, "settings.json");
    const store = createEarlyFeatureStore(path);
    await Promise.all([store.save({feature:"chat",enabled:false}),store.save({feature:"developmentSources",enabled:true})]);
    assert.deepEqual(await createEarlyFeatureStore(path).read(), {chat:false,developmentSources:true,deviceSources:false});
  } finally { await rm(folder, {force:true,recursive:true}); }
});
test("a server keeps its choices in its data directory, so a replaced container still has them", async () => {
  const folder = await mkdtemp(join(tmpdir(), "early-features-data-"));
  const before = { HOME: process.env.HOME, PDPP_DATA_DIR: process.env.PDPP_DATA_DIR };
  // A home of its own too: a store that ignores the data directory must not write to the real one.
  Object.assign(process.env, { HOME: join(folder, "home"), PDPP_DATA_DIR: folder });
  try {
    await createEarlyFeatureStore().save({feature:"deviceSources",enabled:true});
    assert.deepEqual(JSON.parse(await readFile(join(folder, "early-features.json"), "utf8")), {deviceSources:true});
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await rm(folder, {force:true,recursive:true});
  }
});
