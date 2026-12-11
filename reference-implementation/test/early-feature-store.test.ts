// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createEarlyFeatureStore, earlyFlags, parseEarlyFeatureChange } from "../server/early-feature-store.ts";

test("Chat inherits the environment default, device collectors start on as before, and a saved false wins", () => {
  assert.deepEqual(earlyFlags({}, false), {chat:false,developmentSources:false,deviceSources:true});
  assert.deepEqual(earlyFlags({}, true), {chat:true,developmentSources:false,deviceSources:true});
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
    assert.deepEqual(await createEarlyFeatureStore(path).read(), {chat:false,developmentSources:true,deviceSources:true});
  } finally { await rm(folder, {force:true,recursive:true}); }
});
