// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  CACHED_PATHS,
  cachePaths,
  connectorPaths,
  runVerifyInstalledDependencies,
  verifyInstalledTrees,
} from "./verify-installed-dependencies.mjs"

const roots = []
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true })
})

function writeJson(path, value) {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}

// One tree: a lockfile, the hidden lockfile npm writes after `npm ci`, and a
// package on disk for each entry. `root` has a workspace `pkg` linked in.
function createFixture({ withWorkspaceLink = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "installed-deps-"))
  roots.push(root)
  writeJson(join(root, "package-lock.json"), {
    packages: {
      "": {},
      "node_modules/left-pad": { version: "1.3.0" },
      "node_modules/pkg": { resolved: "workspace/pkg", link: true },
      "workspace/pkg": { version: "0.0.1" },
    },
  })
  writeJson(join(root, "node_modules", ".package-lock.json"), {
    packages: {
      "node_modules/left-pad": { version: "1.3.0" },
      "node_modules/pkg": { resolved: "workspace/pkg", link: true },
      "workspace/pkg": { version: "0.0.1" },
    },
  })
  writeJson(join(root, "node_modules", "left-pad", "package.json"), {
    name: "left-pad",
    version: "1.3.0",
  })
  writeJson(join(root, "workspace", "pkg", "package.json"), {
    name: "pkg",
    version: "0.0.1",
  })
  if (withWorkspaceLink) {
    symlinkSync(
      join(root, "workspace", "pkg"),
      join(root, "node_modules", "pkg"),
      "junction"
    )
  } else {
    writeJson(join(root, "node_modules", "pkg", "package.json"), {
      name: "pkg",
      version: "0.0.1",
    })
  }
  return root
}

const options = { trees: ["."], smoke: () => null }

describe("verifyInstalledTrees", () => {
  it("accepts a tree that matches its lockfile", () => {
    expect(verifyInstalledTrees(createFixture(), options)).toEqual({
      valid: true,
      reason: "",
    })
  })

  it("rejects a tree restored without its hidden lockfile", () => {
    const root = createFixture()
    rmSync(join(root, "node_modules", ".package-lock.json"))
    expect(verifyInstalledTrees(root, options)).toMatchObject({
      valid: false,
      reason: expect.stringContaining(".package-lock.json is missing"),
    })
  })

  it("rejects a package that npm recorded but the restore lost", () => {
    const root = createFixture()
    rmSync(join(root, "node_modules", "left-pad"), { recursive: true })
    expect(verifyInstalledTrees(root, options)).toMatchObject({
      valid: false,
      reason: "root: node_modules/left-pad is missing",
    })
  })

  it("rejects a package installed at another version than the lockfile", () => {
    const root = createFixture()
    writeJson(join(root, "node_modules", "left-pad", "package.json"), {
      name: "left-pad",
      version: "1.2.0",
    })
    expect(verifyInstalledTrees(root, options)).toMatchObject({
      valid: false,
      reason: "root: node_modules/left-pad is 1.2.0, the lockfile has 1.3.0",
    })
  })

  it("rejects a workspace package restored as a copy instead of a link", () => {
    const root = createFixture({ withWorkspaceLink: false })
    expect(verifyInstalledTrees(root, options)).toMatchObject({
      valid: false,
      reason: expect.stringContaining(
        "node_modules/pkg does not resolve to workspace/pkg"
      ),
    })
  })

  it("rejects a tree whose native addon does not load", () => {
    const root = createFixture()
    writeJson(join(root, "node_modules", ".package-lock.json"), {
      packages: {
        "node_modules/better-sqlite3": { version: "13.0.0" },
        "node_modules/pkg": { resolved: "workspace/pkg", link: true },
      },
    })
    writeJson(join(root, "node_modules", "better-sqlite3", "package.json"), {
      name: "better-sqlite3",
      version: "13.0.0",
    })
    expect(
      verifyInstalledTrees(root, {
        trees: ["."],
        smoke: dir => `native addon does not load: ${dir}`,
      })
    ).toMatchObject({
      valid: false,
      reason: expect.stringContaining("native addon does not load"),
    })
  })

  it("rejects a node-gyp addon restored without its compiled binary", () => {
    const root = createFixture()
    const addon = join(root, "node_modules", "left-pad")
    writeFileSync(join(addon, "binding.gyp"), "{}")
    mkdirSync(join(addon, "node_modules", "dep", "build"), { recursive: true })
    writeFileSync(join(addon, "node_modules", "dep", "build", "dep.node"), "")
    expect(verifyInstalledTrees(root, options)).toMatchObject({
      valid: false,
      reason:
        "root: node_modules/left-pad is a native addon without its compiled binary",
    })
    mkdirSync(join(addon, "build", "Release"), { recursive: true })
    writeFileSync(join(addon, "build", "Release", "left_pad.node"), "")
    expect(verifyInstalledTrees(root, options)).toEqual({
      valid: true,
      reason: "",
    })
  })

  it("treats a gypfile package like one with binding.gyp", () => {
    const root = createFixture()
    writeJson(join(root, "node_modules", "left-pad", "package.json"), {
      name: "left-pad",
      version: "1.3.0",
      gypfile: true,
    })
    expect(verifyInstalledTrees(root, options)).toMatchObject({
      valid: false,
      reason: expect.stringContaining("without its compiled binary"),
    })
  })

  it("runs the native addon check only for SQLite addons", () => {
    const root = createFixture()
    const checked = []
    verifyInstalledTrees(root, {
      trees: ["."],
      smoke: dir => {
        checked.push(dir)
        return null
      },
    })
    expect(checked).toEqual([])
  })

  it("loads a real addon-shaped module in a child process", () => {
    const root = createFixture()
    writeJson(join(root, "node_modules", ".package-lock.json"), {
      packages: { "node_modules/better-sqlite3": { version: "1.0.0" } },
    })
    writeJson(join(root, "node_modules", "better-sqlite3", "package.json"), {
      name: "better-sqlite3",
      version: "1.0.0",
      main: "index.js",
    })
    writeFileSync(
      join(root, "node_modules", "better-sqlite3", "index.js"),
      'module.exports = class { constructor() { throw new Error("no binding") } }'
    )
    writeJson(join(root, "package-lock.json"), { packages: {} })
    expect(verifyInstalledTrees(root, { trees: ["."] })).toMatchObject({
      valid: false,
      reason: expect.stringContaining("native addon does not load"),
    })
  })
})

describe("runVerifyInstalledDependencies", () => {
  it("reports valid=true and keeps the trees", () => {
    const root = createFixture()
    const output = join(root, "github-output")
    const lines = []
    runVerifyInstalledDependencies({
      root,
      env: { GITHUB_OUTPUT: output },
      log: line => lines.push(line),
      ...options,
    })
    expect(readFileSync(output, "utf8")).toBe("valid=true\n")
    expect(existsSync(join(root, "node_modules"))).toBe(true)
    expect(lines.join("\n")).not.toContain("::warning::")
  })

  it("reports valid=false, warns, and deletes every cached path", () => {
    const root = createFixture()
    for (const path of [
      "pdpp-runtime/node_modules",
      "reference-implementation/node_modules",
    ]) {
      mkdirSync(join(root, path), { recursive: true })
    }
    writeFileSync(join(root, "pdpp-runtime", ".install-stamp"), "stale\n")
    rmSync(join(root, "node_modules", "left-pad"), { recursive: true })
    const output = join(root, "github-output")
    const lines = []
    runVerifyInstalledDependencies({
      root,
      env: { GITHUB_OUTPUT: output },
      log: line => lines.push(line),
      ...options,
    })
    expect(readFileSync(output, "utf8")).toBe("valid=false\n")
    expect(lines.join("\n")).toContain("::warning::")
    for (const path of CACHED_PATHS) {
      expect(existsSync(join(root, path)), path).toBe(false)
    }
  })

  it("treats a crash inside the check as a miss", () => {
    const root = createFixture()
    writeJson(join(root, "node_modules", ".package-lock.json"), {
      packages: { "node_modules/better-sqlite3": { version: "1.0.0" } },
    })
    writeJson(join(root, "node_modules", "better-sqlite3", "package.json"), {
      name: "better-sqlite3",
      version: "1.0.0",
    })
    const output = join(root, "github-output")
    runVerifyInstalledDependencies({
      root,
      env: { GITHUB_OUTPUT: output },
      log: () => {},
      trees: ["."],
      smoke: () => {
        throw new Error("boom")
      },
    })
    expect(readFileSync(output, "utf8")).toBe("valid=false\n")
  })
})

describe("cache paths", () => {
  function writeConnectorLock(root, connectors) {
    writeJson(join(root, "connectors", "lock.json"), { connectors })
  }

  it("adds one directory per connector source, and per collection profile", () => {
    const root = mkdtempSync(join(tmpdir(), "installed-deps-"))
    roots.push(root)
    writeConnectorLock(root, [
      {
        connectorId: "github-playwright",
        sourceFiles: { metadata: "github/github.json" },
      },
      {
        connectorId: "github-extra",
        sourceFiles: { metadata: "github/extra.json" },
      },
      { connectorId: "ynab-pdpp", artifactKind: "pdpp-collection-profile" },
    ])
    expect(connectorPaths(root)).toEqual([
      "connectors/collection-profiles/ynab-pdpp",
      "connectors/github",
    ])
    expect(cachePaths(root)).toEqual([
      ...CACHED_PATHS,
      "connectors/collection-profiles/ynab-pdpp",
      "connectors/github",
    ])
  })

  it("rejects a connector id that could escape the connectors directory", () => {
    const root = mkdtempSync(join(tmpdir(), "installed-deps-"))
    roots.push(root)
    writeConnectorLock(root, [
      { connectorId: "../../etc", artifactKind: "pdpp-collection-profile" },
    ])
    expect(() => connectorPaths(root)).toThrow("Invalid connector id")
    // The cache falls back to the dependency trees alone.
    expect(cachePaths(root)).toEqual(CACHED_PATHS)
  })
})
