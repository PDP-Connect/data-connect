// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const root = new URL("../", import.meta.url)

// The workspace settings that decide how install-time scripts run. The fixture
// takes them from the real pnpm-workspace.yaml so the test follows the repository
// policy instead of a copy of it.
const POLICY_KEYS = [
  "childConcurrency",
  "linkWorkspacePackages",
  "preferWorkspacePackages",
  "verifyDepsBeforeRun",
]

export function fixtureWorkspaceYaml(policyText, { without = [] } = {}) {
  // This test runs before any install, so it reads the policy lines directly
  // instead of through a YAML library. Each policy key is a one-line scalar.
  const lines = ["packages:", '  - "vendor/*"']
  for (const key of POLICY_KEYS) {
    if (without.includes(key)) continue
    const setting = new RegExp(`^${key}:[ \t]*(.+?)[ \t]*$`, "m").exec(policyText)
    if (setting) lines.push(`${key}: ${setting[1]}`)
  }
  return `${lines.join("\n")}\n`
}

function installFixture({ without = [] } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), "vendor-build-race-"))
  const pnpm = args =>
    // Run from the repository root so Corepack picks the pinned pnpm, and point
    // pnpm at the fixture with `--dir`. A `packageManager` pin inside the
    // fixture would make pnpm fetch its own metadata, which `--offline` forbids.
    execFileSync("pnpm", ["--dir", scratch, ...args], {
      cwd: fileURLToPath(root),
      encoding: "utf8",
      timeout: 60_000,
      shell: process.platform === "win32",
    })
  try {
    writeFileSync(
      join(scratch, "pnpm-workspace.yaml"),
      fixtureWorkspaceYaml(
        readFileSync(new URL("pnpm-workspace.yaml", root), "utf8"),
        { without }
      )
    )
    writeFileSync(
      join(scratch, "package.json"),
      JSON.stringify({
        name: "vendor-build-race-fixture",
        private: true,
      })
    )
    // Keep the real prepare commands and MCP -> CLI invocation. Replace only
    // compilation with a slow writer that detects simultaneous dist ownership.
    for (const name of ["cli", "mcp-server"]) {
      const { scripts } = JSON.parse(
        readFileSync(
          new URL(`reference-implementation/vendor/${name}/package.json`, root),
          "utf8"
        )
      )
      const build =
        name === "cli"
          ? "node ../../build.cjs cli"
          : scripts.build.replace(
              "node --import tsx scripts/build.ts",
              "node ../../build.cjs mcp-server"
            )
      if (name === "mcp-server") assert.notEqual(build, scripts.build)
      mkdirSync(join(scratch, "vendor", name), { recursive: true })
      writeFileSync(
        join(scratch, "vendor", name, "package.json"),
        JSON.stringify({
          name: `@pdpp/${name}`,
          version: "0.0.0",
          scripts: { prepare: scripts.prepare, build },
          ...(name === "mcp-server"
            ? { dependencies: { "@pdpp/cli": "*" } }
            : {}),
        })
      )
    }
    writeFileSync(
      join(scratch, "build.cjs"),
      `
const fs = require("node:fs");
const path = require("node:path");
const name = process.argv[2];
const lock = path.join(__dirname, name + ".lock");
try { fs.mkdirSync(lock); } catch { throw new Error("Concurrent build of " + name); }
setTimeout(() => {
  fs.mkdirSync("dist", { recursive: true });
  fs.writeFileSync("dist/complete", name);
  fs.appendFileSync(path.join(__dirname, "builds.log"), name + "\\n");
  fs.rmdirSync(lock);
}, 1000);
`
    )
    pnpm(["install", "--offline", "--no-frozen-lockfile"])
    for (const name of ["cli", "mcp-server"]) {
      assert.equal(
        readFileSync(join(scratch, "vendor", name, "dist/complete"), "utf8"),
        name
      )
    }
    return readFileSync(join(scratch, "builds.log"), "utf8")
      .trim()
      .split("\n")
      .sort()
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

test("pnpm install serializes vendored prepares that build the same CLI directory", () => {
  // mcp-server depends on cli, so pnpm runs cli's prepare first, then
  // mcp-server's prepare (which builds cli again). The fixture lets the build
  // script fail if two builds ever overlap in the cli directory.
  assert.deepEqual(installFixture(), ["cli", "cli", "mcp-server"])
})
