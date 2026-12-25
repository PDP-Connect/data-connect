#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const checkedGeneratedPaths = [
  "reference-implementation/vendor/cli/src/ref/list-envelope.ts",
];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", ...options });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function assertGeneratedArtifactCurrent({ label, generator, trackedPath }) {
  const scratchDir = mkdtempSync(join(tmpdir(), "pdpp-generated-artifacts-"));
  try {
    const scratchPath = join(scratchDir, trackedPath.split("/").at(-1));
    run(generator.command, [...generator.args, scratchPath]);
    const generated = readFileSync(scratchPath, "utf8");
    const tracked = readFileSync(join(root, trackedPath), "utf8");
    if (generated !== tracked) {
      console.error(`[generated-artifacts:check] ${label} is stale: ${trackedPath}`);
      console.error(`[generated-artifacts:check] rerun: ${generator.refreshCommand}`);
      process.exit(1);
    }
  } finally {
    rmSync(scratchDir, { force: true, recursive: true });
  }
}

assertGeneratedArtifactCurrent({
  label: "CLI list-envelope copy",
  generator: {
    command: "node",
    args: ["--experimental-strip-types", "reference-implementation/vendor/cli/scripts/generate-list-envelope.ts"],
    refreshCommand:
      "node --experimental-strip-types reference-implementation/vendor/cli/scripts/generate-list-envelope.ts",
  },
  trackedPath: "reference-implementation/vendor/cli/src/ref/list-envelope.ts",
});

run("git", ["diff", "--exit-code", "--", ...checkedGeneratedPaths]);
run("git", ["diff", "--cached", "--exit-code", "--", ...checkedGeneratedPaths]);
