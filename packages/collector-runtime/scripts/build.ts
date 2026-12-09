// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { copyFile, rm } from "node:fs/promises";
import path from "node:path";
import { platform } from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(packageRoot, "dist");

await rm(distDir, { force: true, recursive: true });
await execFileAsync("npx", ["tsc", "--project", "tsconfig.build.json"], {
  cwd: packageRoot,
  shell: platform === "win32",
});
await Promise.all(
  ["observation-schema.generated.mjs", "observation-schema.generated.d.mts"].map((asset) =>
    copyFile(path.join(packageRoot, "src", asset), path.join(distDir, asset))
  )
);
