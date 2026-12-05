// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The product's installed packages must match its lockfile at every importer and every depth.
 * Run with: node --import tsx --test e2e/scenes/product-lock.test.ts
 */

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { assertInstalledMatchesLock, installProblems, lockExpectations } from "./product.ts"

// An app (the root importer) and a workspace importer, `apps/console`. The root needs `top`, which
// needs `middle`, which needs `leaf`. The console needs `lib` and, optionally, a wasm fallback that
// only a wasm32 CPU installs, which in turn needs `wasm-helper`.
const LOCK = `---
configDependencies: {}
packageManagerDependencies:
  pnpm:
    specifier: 12.26.0
    version: 12.26.0
---
lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      top:
        specifier: ^1.0.0
        version: 1.0.0
      '@scope/pkg':
        specifier: ^3.0.0
        version: 3.0.0(peer@1.0.0)
      console:
        specifier: workspace:*
        version: link:apps/console

  apps/console:
    dependencies:
      lib:
        specifier: ^2.0.0
        version: 2.0.0
    optionalDependencies:
      wasm-fallback:
        specifier: ^1.0.0
        version: 1.0.0

packages:

  top@1.0.0:
    resolution: {integrity: sha512-a}

  middle@1.0.0:
    resolution: {integrity: sha512-b}

  leaf@1.0.0:
    resolution: {integrity: sha512-c}

  lib@2.0.0:
    resolution: {integrity: sha512-d}

  '@scope/pkg@3.0.0':
    resolution: {integrity: sha512-e}

  peer@1.0.0:
    resolution: {integrity: sha512-f}

  wasm-fallback@1.0.0:
    resolution: {integrity: sha512-g}
    cpu: [wasm32]

  wasm-helper@1.0.0:
    resolution: {integrity: sha512-h}

snapshots:

  top@1.0.0:
    dependencies:
      middle: 1.0.0

  middle@1.0.0:
    dependencies:
      leaf: 1.0.0

  leaf@1.0.0: {}

  lib@2.0.0: {}

  '@scope/pkg@3.0.0(peer@1.0.0)':
    dependencies:
      peer: 1.0.0

  peer@1.0.0: {}

  wasm-fallback@1.0.0:
    dependencies:
      wasm-helper: 1.0.0
    optional: true

  wasm-helper@1.0.0:
    optional: true
`

function writePackage(directory: string, version: string) {
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, "package.json"), JSON.stringify({ version }))
}

/** A product checkout whose install matches `LOCK`; `store` entries are `[directory name, package name, version]`. */
function fixture(overrides: { store?: [string, string, string][]; importerLinks?: Record<string, string> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "product-lock-"))
  writeFileSync(join(root, "pnpm-lock.yaml"), LOCK)
  mkdirSync(join(root, "apps/console"), { recursive: true })
  const store: [string, string, string][] = overrides.store ?? [
    ["top@1.0.0", "top", "1.0.0"],
    ["middle@1.0.0", "middle", "1.0.0"],
    ["leaf@1.0.0", "leaf", "1.0.0"],
    ["lib@2.0.0", "lib", "2.0.0"],
    ["@scope+pkg@3.0.0_peer@1.0.0", "@scope/pkg", "3.0.0"],
    ["peer@1.0.0", "peer", "1.0.0"],
  ]
  for (const [directory, name, version] of store) writePackage(join(root, "node_modules/.pnpm", directory, "node_modules", name), version)
  const links: Record<string, string> = { "top": "1.0.0", "@scope/pkg": "3.0.0", ...overrides.importerLinks }
  for (const [name, version] of Object.entries(links)) writePackage(join(root, "node_modules", name), version)
  writePackage(join(root, "apps/console/node_modules/lib"), overrides.importerLinks?.["apps/console lib"] ?? "2.0.0")
  symlinkSync("../apps/console", join(root, "node_modules/console"))
  return root
}

const withFixture = (overrides: Parameters<typeof fixture>[0], body: (root: string) => void) => {
  const root = fixture(overrides)
  try {
    body(root)
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
}

test("a matching install passes, whatever platform the optional wasm fallback limits itself to", () => {
  withFixture({}, root => {
    assertInstalledMatchesLock(root)
    assert.deepEqual(installProblems(root, LOCK, { platform: "linux", arch: "x64", libc: "glibc" }), [])
  })
})

test("a stale transitive package fails, though no importer lists it", () => {
  const store: [string, string, string][] = [
    ["top@1.0.0", "top", "1.0.0"],
    ["middle@1.0.0", "middle", "1.0.0"],
    ["leaf@0.9.0", "leaf", "0.9.0"],
    ["lib@2.0.0", "lib", "2.0.0"],
    ["@scope+pkg@3.0.0_peer@1.0.0", "@scope/pkg", "3.0.0"],
    ["peer@1.0.0", "peer", "1.0.0"],
  ]
  withFixture({ store }, root => {
    assert.throws(() => assertInstalledMatchesLock(root), /leaf@1\.0\.0 is in the lockfile but not in the install/)
  })
})

test("a stale direct dependency of a workspace importer fails", () => {
  withFixture({ importerLinks: { "apps/console lib": "1.5.0" } }, root => {
    assert.throws(() => assertInstalledMatchesLock(root), /apps\/console: lib is 1\.5\.0 but the lockfile wants 2\.0\.0/)
  })
})

test("a locked package missing from the install fails, and the failure names it", () => {
  const store: [string, string, string][] = [
    ["top@1.0.0", "top", "1.0.0"],
    ["lib@2.0.0", "lib", "2.0.0"],
    ["@scope+pkg@3.0.0_peer@1.0.0", "@scope/pkg", "3.0.0"],
    ["peer@1.0.0", "peer", "1.0.0"],
  ]
  withFixture({ store }, root => {
    const problems = installProblems(root, LOCK, { platform: "linux", arch: "x64", libc: "glibc" })
    assert.deepEqual(problems.sort(), ["leaf@1.0.0 is in the lockfile but not in the install", "middle@1.0.0 is in the lockfile but not in the install"])
  })
})

test("a package that is installed only on a wasm32 CPU is expected there and nowhere else", () => {
  withFixture({}, root => {
    const wasm = installProblems(root, LOCK, { platform: "linux", arch: "wasm32", libc: "glibc" })
    assert.ok(wasm.some(problem => problem.startsWith("apps/console: wasm-fallback is not installed")))
    assert.ok(wasm.includes("wasm-helper@1.0.0 is in the lockfile but not in the install"))
    assert.deepEqual(installProblems(root, LOCK, { platform: "linux", arch: "x64", libc: "glibc" }), [])
  })
})

test("a checkout without a pnpm-lock.yaml is not checked", () => {
  const root = mkdtempSync(join(tmpdir(), "product-lock-"))
  try {
    assertInstalledMatchesLock(root)
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})

test("the lock reader takes the project document and quoted, peer-suffixed and aliased names", () => {
  const lock = `---
packageManagerDependencies:
  pnpm:
    version: 12.26.0
---
lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      typescript:
        specifier: npm:@typescript/typescript6@^6.0.2
        version: '@typescript/typescript6@6.0.2'

packages:

  '@typescript/typescript6@6.0.2':
    resolution: {integrity: sha512-x}
    os: [linux, darwin]

snapshots:

  '@typescript/typescript6@6.0.2': {}
`
  const { importers, packages, snapshots } = lockExpectations(lock)
  assert.deepEqual(importers.get("."), [{ name: "typescript", version: "@typescript/typescript6@6.0.2", optional: false }])
  assert.deepEqual([...packages.keys()], ["@typescript/typescript6@6.0.2"])
  assert.deepEqual(packages.get("@typescript/typescript6@6.0.2")?.os, ["linux", "darwin"])
  assert.deepEqual([...snapshots.keys()], ["@typescript/typescript6@6.0.2"])
})

