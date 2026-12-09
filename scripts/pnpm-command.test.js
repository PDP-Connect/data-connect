// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { pnpmCommand } from "./pnpm-command.js"

const roots = []

function executables() {
  const root = mkdtempSync(join(tmpdir(), "pnpm-command-"))
  roots.push(root)
  const files = {
    native: join(root, "pnpm"),
    script: join(root, "pnpm.cjs"),
    npmCli: join(root, "npm-cli.js"),
  }
  for (const file of Object.values(files)) writeFileSync(file, "")
  return files
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})

describe("pnpmCommand", () => {
  it("runs the executable pnpm named in npm_execpath directly", () => {
    const { native } = executables()
    expect(pnpmCommand({ env: { npm_execpath: native }, platformName: "linux" })).toEqual({
      command: native,
      args: [],
      shell: false,
    })
  })

  it("runs a JavaScript pnpm entry through the given Node", () => {
    const { script } = executables()
    expect(
      pnpmCommand({ env: { npm_execpath: script }, nodePath: "node", platformName: "win32" })
    ).toEqual({ command: "node", args: [script], shell: false })
  })

  it("does not mistake npm's CLI for pnpm, and finds pnpm on PATH instead", () => {
    const { npmCli } = executables()
    expect(pnpmCommand({ env: { npm_execpath: npmCli }, platformName: "linux" })).toEqual({
      command: "pnpm",
      args: [],
      shell: false,
    })
    expect(pnpmCommand({ env: {}, platformName: "linux" }).command).toBe("pnpm")
  })

  it("goes through a shell for pnpm.cmd on Windows", () => {
    expect(pnpmCommand({ env: {}, platformName: "win32" })).toEqual({
      command: "pnpm.cmd",
      args: [],
      shell: true,
    })
  })
})
