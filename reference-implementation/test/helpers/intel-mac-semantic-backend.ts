// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLocalTransformerBackend } from "../../server/search-semantic.ts";

/** The product's local search model as it is on a Mac with an Intel chip. Starting its process fails the test. */
export function intelMacSemanticBackend() {
  return makeLocalTransformerBackend(
    {
      cacheDir: join(tmpdir(), "intel-mac-no-model"),
      dimensions: 3,
      distanceMetric: "cosine",
      downloadAllowed: true,
      dtype: "q4",
      languageBias: { note: "fixture", primary: "en" },
      modelId: "fixture-model",
      profileId: "fixture",
    },
    {
      arch: "x64",
      executorOptions: {
        spawnChild: () => {
          throw new Error("an Intel Mac must not start the search model");
        },
      },
      platform: "darwin",
    }
  );
}
