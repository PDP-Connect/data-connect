// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REFERENCE_IMPL_DIR = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const REPO_ROOT = dirname(REFERENCE_IMPL_DIR);

export interface ConsoleBuildPaths {
  buildIdPath: string;
  prerenderManifestPath: string;
  standaloneServerPath: string;
}

export function consoleBuildPathsForDistDir(
  repoRoot: string = REPO_ROOT,
  distDir: string = ".next"
): ConsoleBuildPaths {
  const buildDir = join(repoRoot, "apps/console", distDir);
  return {
    buildIdPath: join(buildDir, "BUILD_ID"),
    prerenderManifestPath: join(buildDir, "prerender-manifest.json"),
    standaloneServerPath: join(buildDir, "standalone/apps/console/server.js"),
  };
}

export function requireConsoleBuild(
  repoRoot: string = REPO_ROOT,
  distDir: string = ".next"
): ConsoleBuildPaths {
  const paths = consoleBuildPathsForDistDir(repoRoot, distDir);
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
