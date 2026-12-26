// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { makeLocalTransformerBackend } from "../server/search-semantic.ts";

for (const [platform, arch] of [["darwin", "x64"], ["darwin", "arm64"], ["linux", "x64"]] as const) {
  test(`local semantic preparation on ${platform}/${arch}`, async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdpp-platform-fixture-"));
    let childAttempts = 0;
    const config = {
      cacheDir, dimensions: 3, distanceMetric: "cosine" as const,
      downloadAllowed: true, dtype: "q4",
      languageBias: { note: "fixture", primary: "en" },
      modelId: "fixture-model", profileId: "fixture",
    };
    const options = {
      platform, arch,
      executorOptions: {
        spawnChild: () => { childAttempts += 1; throw new Error("fixture prevents a child"); },
      },
    };
    const backend = makeLocalTransformerBackend(config, options);
    try {
      if (platform === "darwin" && arch === "x64") {
        assert.equal(backend.available(), false, "Intel Mac cannot offer local semantic search");
        assert.equal((backend.downloadAllowed as () => boolean)(), false);
        assert.equal(backend.deviceIngestMayDeferSemantic?.(), true, "another computer's history does not wait for it");
        assert.equal(backend.warmStatus?.()?.mode, "lexical_only");
        assert.equal(backend.warmStatus?.()?.reason, "intel_mac_unsupported");
        await backend.prepare?.();
        assert.equal(childAttempts, 0, "unsupported preparation starts no child");
        await assert.rejects(backend.embedDocument("fixture"), /intel_mac_unsupported/);
        assert.equal(childAttempts, 0);
        assert.deepEqual(fs.readdirSync(cacheDir), []);
      } else {
        assert.equal(backend.available(), true);
        assert.equal(backend.deviceIngestMayDeferSemantic?.(), false, "a model still to be fetched is worth another try");
        assert.equal((backend.downloadAllowed as () => boolean)(), true);
        assert.equal(backend.warmStatus?.()?.status, "not_started");
        assert.equal(backend.warmStatus?.()?.reason, undefined);
        await assert.rejects(backend.prepare?.() ?? Promise.resolve(), /transformer_spawn_failed/);
        assert.equal(childAttempts, 1, "supported preparation still tries the existing child path");
        assert.equal(backend.deviceIngestMayDeferSemantic?.(), false, "a start that failed may work the next time");
      }
    } finally {
      await backend.close?.();
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
}
