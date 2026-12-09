// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  pnpmInstallCommand,
  runEnsurePdppRuntime,
} from "./ensure-pdpp-runtime.js"

function createRuntimeFixture() {
  const root = mkdtempSync(join(tmpdir(), "pdpp-runtime-install-"))
  writeFileSync(join(root, "package.json"), "{}")
  writeFileSync(join(root, "pnpm-lock.yaml"), "")
  writeFileSync(join(root, "pnpm-workspace.yaml"), "")
  return root
}

describe("ensure PDPP runtime dependencies", () => {
  it("falls back to pnpm.cmd through a shell on Windows", () => {
    expect(
      pnpmInstallCommand({
        env: {},
        platformName: "win32",
        nodePath: "C:\\hostedtoolcache\\node.exe",
      })
    ).toEqual({
      command: "pnpm.cmd",
      args: ["install", "--frozen-lockfile", "--ignore-scripts"],
      shell: true,
    })
  })

  it("installs from the committed lockfile without running install scripts", () => {
    expect(pnpmInstallCommand({ env: {}, platformName: "linux" })).toEqual({
      command: "pnpm",
      args: ["install", "--frozen-lockfile", "--ignore-scripts"],
      shell: false,
    })
  })

  it("reports spawn errors and non-zero exits with useful messages", () => {
    const root = createRuntimeFixture()
    try {
      expect(() =>
        runEnsurePdppRuntime({
          root,
          spawn: () => ({ error: new Error("spawn pnpm ENOENT") }),
        })
      ).toThrow("spawn pnpm ENOENT")

      expect(() =>
        runEnsurePdppRuntime({
          root,
          spawn: () => ({ status: 1 }),
        })
      ).toThrow("pnpm exited with status 1")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("writes the install stamp after pnpm restores runtime packages", () => {
    const root = createRuntimeFixture()
    try {
      let invocation
      const status = runEnsurePdppRuntime({
        root,
        spawn: (...args) => {
          invocation = args
          for (const dependency of ["p-queue", "patchright"]) {
            const packageRoot = join(root, "node_modules", dependency)
            mkdirSync(packageRoot, { recursive: true })
            writeFileSync(join(packageRoot, "package.json"), "{}")
          }
          return { status: 0 }
        },
        platformName: "linux",
        env: {},
      })

      expect(status).toBe(0)
      expect(invocation).toEqual([
        "pnpm",
        ["install", "--frozen-lockfile", "--ignore-scripts"],
        { cwd: root, stdio: "inherit", shell: false },
      ])
      expect(readFileSync(join(root, ".install-stamp"), "utf8")).toMatch(/\S/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
