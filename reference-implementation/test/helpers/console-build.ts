// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REFERENCE_IMPL_DIR = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const REPO_ROOT = dirname(REFERENCE_IMPL_DIR);
const BUILD_DIR = join(REPO_ROOT, "apps/console", ".next");

export interface ConsoleBuildPaths {
  buildIdPath: string;
  prerenderManifestPath: string;
  standaloneServerPath: string;
}

export function requireConsoleBuild(): ConsoleBuildPaths {
  const paths = {
    buildIdPath: join(BUILD_DIR, "BUILD_ID"),
    prerenderManifestPath: join(BUILD_DIR, "prerender-manifest.json"),
    standaloneServerPath: join(BUILD_DIR, "standalone/apps/console/server.js"),
  };
  const missing = Object.values(paths).filter((path) => !existsSync(path));
  if (missing.length > 0) {
    const shard = process.env.PDPP_TEST_SHARD_INDEX;
    const shardLabel = shard === undefined ? "" : " in shard " + shard;
    const remedy =
      shard === undefined
        ? "run `npm --prefix apps/console run build` before this test"
        : "the shard must build apps/console first (run `npm --prefix apps/console run build` locally)";
    throw new Error(
      "Console build output is missing " +
        missing.join(", ") +
        shardLabel +
        "; " +
        remedy +
        "."
    );
  }
  return paths;
}
