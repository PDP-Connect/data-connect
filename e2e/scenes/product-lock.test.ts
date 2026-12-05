// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The product's installed packages must match its lockfile at every importer and every depth.
 * Run with: node --import tsx --test e2e/scenes/product-lock.test.ts
 */

import assert from "node:assert/strict"
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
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


const HOST = { platform: "linux", arch: "x64", libc: "glibc" } as const

test("a CRLF lockfile is read the same as an LF one", () => {
  const crlf = LOCK.replace(/\n/g, "\r\n")
  const expected = lockExpectations(LOCK)
  const actual = lockExpectations(crlf)
  assert.deepEqual([...actual.importers.keys()], [...expected.importers.keys()])
  assert.deepEqual([...actual.packages.keys()], [...expected.packages.keys()])
  assert.deepEqual([...actual.snapshots.keys()], [...expected.snapshots.keys()])
  assert.ok(actual.importers.size === 2 && actual.packages.size > 0)
})

test("a CRLF lockfile does not make a stale install pass", () => {
  const store: [string, string, string][] = [
    ["top@1.0.0", "top", "1.0.0"],
    ["middle@1.0.0", "middle", "1.0.0"],
    ["leaf@0.9.0", "leaf", "0.9.0"],
    ["lib@2.0.0", "lib", "2.0.0"],
    ["@scope+pkg@3.0.0_peer@1.0.0", "@scope/pkg", "3.0.0"],
    ["peer@1.0.0", "peer", "1.0.0"],
  ]
  withFixture({ store }, root => {
    const crlf = LOCK.replace(/\n/g, "\r\n")
    assert.deepEqual(installProblems(root, crlf, HOST), installProblems(root, LOCK, HOST))
    assert.ok(installProblems(root, crlf, HOST).length > 0)
  })
})

// Dependencies that are not registry versions: a tarball in the repository, a git-hosted tarball and a
// workspace link. The lock gives the first two a `version` in the package table and the third a path.
const SOURCES_LOCK = `---
packageManagerDependencies:
  pnpm:
    version: 12.26.0
---
lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      tarball-dep:
        specifier: file:vendor/tarball-dep-1.0.0.tgz
        version: file:vendor/tarball-dep-1.0.0.tgz
      git-dep:
        specifier: https://codeload.github.com/o/git-dep/tar.gz/abc123
        version: https://codeload.github.com/o/git-dep/tar.gz/abc123
      linked:
        specifier: workspace:*
        version: link:packages/linked

packages:

  tarball-dep@file:vendor/tarball-dep-1.0.0.tgz:
    resolution: {integrity: sha512-t, tarball: file:vendor/tarball-dep-1.0.0.tgz}
    version: 1.0.0

  git-dep@https://codeload.github.com/o/git-dep/tar.gz/abc123:
    resolution: {gitHosted: true, integrity: sha512-g, tarball: https://codeload.github.com/o/git-dep/tar.gz/abc123}
    version: 2.0.0

snapshots:

  tarball-dep@file:vendor/tarball-dep-1.0.0.tgz: {}

  git-dep@https://codeload.github.com/o/git-dep/tar.gz/abc123: {}
`

/** An install that matches `SOURCES_LOCK`, with the given versions and link shape for the three source packages. */
function sourcesFixture({ tarball = "1.0.0", git = "2.0.0", link = "symlink", installedLock = SOURCES_LOCK }: { tarball?: string; git?: string; link?: "symlink" | "copy" | "elsewhere"; installedLock?: string | null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "product-lock-sources-"))
  writeFileSync(join(root, "pnpm-lock.yaml"), SOURCES_LOCK)
  // pnpm leaves a copy of the lock it installed from beside the store; it is what says where each source package came from.
  mkdirSync(join(root, "node_modules/.pnpm"), { recursive: true })
  if (installedLock !== null) writeFileSync(join(root, "node_modules/.pnpm/lock.yaml"), installedLock)
  writePackage(join(root, "packages/linked"), "0.0.0")
  writePackage(join(root, "packages/other"), "0.0.0")
  writePackage(join(root, "node_modules/tarball-dep"), tarball)
  writePackage(join(root, "node_modules/git-dep"), git)
  writePackage(join(root, "node_modules/.pnpm/tarball-dep@file+vendor+tarball-dep-1.0.0.tgz/node_modules/tarball-dep"), tarball)
  writePackage(join(root, "node_modules/.pnpm/git-dep@https+++codeload.github.com+o+git-dep+tar.gz+abc123/node_modules/git-dep"), git)
  if (link === "symlink") symlinkSync("../packages/linked", join(root, "node_modules/linked"))
  else if (link === "elsewhere") symlinkSync("../packages/other", join(root, "node_modules/linked"))
  else cpSync(join(root, "packages/linked"), join(root, "node_modules/linked"), { recursive: true })
  return root
}

const withSources = (options: Parameters<typeof sourcesFixture>[0], body: (root: string) => void) => {
  const root = sourcesFixture(options)
  try {
    body(root)
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
}

test("tarball, git and linked dependencies that match the lock pass", () => {
  withSources({}, root => assert.deepEqual(installProblems(root, SOURCES_LOCK, HOST), []))
})

test("a tarball dependency installed at another version than the lock's fails", () => {
  withSources({ tarball: "0.9.0" }, root => {
    assert.ok(installProblems(root, SOURCES_LOCK, HOST).some(problem => /tarball-dep is 0\.9\.0 but the lockfile wants 1\.0\.0/.test(problem)))
  })
})

test("a git-hosted dependency installed at another version than the lock's fails", () => {
  withSources({ git: "1.0.0" }, root => {
    assert.ok(installProblems(root, SOURCES_LOCK, HOST).some(problem => /git-dep is 1\.0\.0 but the lockfile wants 2\.0\.0/.test(problem)))
  })
})

test("a linked workspace package that is a stale copy, not a link, fails", () => {
  withSources({ link: "copy" }, root => {
    assert.ok(installProblems(root, SOURCES_LOCK, HOST).some(problem => /linked is not a link to packages\/linked/.test(problem)))
  })
})

test("a linked workspace package that links somewhere else fails", () => {
  withSources({ link: "elsewhere" }, root => {
    assert.ok(installProblems(root, SOURCES_LOCK, HOST).some(problem => /linked is not a link to packages\/linked/.test(problem)))
  })
})

test("a source dependency whose lock entry has no version to compare fails closed", () => {
  const lock = SOURCES_LOCK.replace("    version: 1.0.0\n", "")
  withSources({}, root => {
    assert.ok(installProblems(root, lock, HOST).some(problem => /tarball-dep.*cannot be checked/.test(problem)))
  })
})

test("a git dependency moved to another commit at the same version fails", () => {
  const moved = SOURCES_LOCK.replaceAll("abc123", "def456")
  withSources({ installedLock: moved }, root => {
    assert.ok(installProblems(root, SOURCES_LOCK, HOST).some(problem => /git-dep@https:\/\/codeload\.github\.com\/o\/git-dep\/tar\.gz\/abc123 is not in the installed lock/.test(problem)))
  })
})

test("a git dependency whose address is unchanged but whose resolved content differs fails", () => {
  const changed = SOURCES_LOCK.replace("sha512-g", "sha512-other")
  withSources({ installedLock: changed }, root => {
    assert.ok(installProblems(root, SOURCES_LOCK, HOST).some(problem => /git-dep@https:.* was installed from a different source/.test(problem)))
  })
})

test("a tarball dependency moved to another file at the same version fails", () => {
  const moved = SOURCES_LOCK.replaceAll("tarball-dep-1.0.0.tgz", "tarball-dep-elsewhere.tgz")
  withSources({ installedLock: moved }, root => {
    assert.ok(installProblems(root, SOURCES_LOCK, HOST).some(problem => /tarball-dep@file:vendor\/tarball-dep-1\.0\.0\.tgz/.test(problem)))
  })
})

test("a source dependency with no record of what was installed fails closed", () => {
  withSources({ installedLock: null }, root => {
    const problems = installProblems(root, SOURCES_LOCK, HOST)
    assert.ok(problems.some(problem => /git-dep@https:.*cannot be verified.*node_modules\/\.pnpm\/lock\.yaml/.test(problem)))
  })
})

test("a source dependency the installed lock does not list fails closed", () => {
  withSources({ installedLock: "lockfileVersion: '9.0'\n\npackages:\n\nsnapshots:\n" }, root => {
    assert.ok(installProblems(root, SOURCES_LOCK, HOST).some(problem => /tarball-dep@file:.*not in the installed lock/.test(problem)))
  })
})

test("a source dependency with no readable resolution on either side fails closed", () => {
  const without = SOURCES_LOCK.replace(/ {4}resolution: .*\n/g, "")
  withSources({ installedLock: without }, root => {
    const problems = installProblems(root, without, HOST)
    assert.ok(problems.some(problem => /git-dep@https:.*no readable resolution/.test(problem)))
    assert.ok(problems.some(problem => /tarball-dep@file:.*no readable resolution/.test(problem)))
  })
})

test("a source dependency whose resolution is written as a block on both sides fails closed", () => {
  const block = SOURCES_LOCK.replace(/ {4}resolution: \{(.*)\}\n/g, (_all, inner: string) => `    resolution:\n${inner.split(", ").map(pair => `      ${pair}\n`).join("")}`)
  withSources({ installedLock: block }, root => {
    assert.ok(installProblems(root, block, HOST).some(problem => /git-dep@https:.*no readable resolution/.test(problem)))
  })
})

test("a source dependency with two store folders at the locked version fails, naming both", () => {
  withSources({}, root => {
    writePackage(join(root, "node_modules/.pnpm/git-dep@https+++codeload.github.com+o+git-dep+tar.gz+abc123_peer@1.0.0/node_modules/git-dep"), "2.0.0")
    const problems = installProblems(root, SOURCES_LOCK, HOST)
    assert.ok(problems.some(problem => /git-dep@https:.*more than one store folder/.test(problem) && problem.includes("git-dep@https+++codeload.github.com+o+git-dep+tar.gz+abc123 ") && problem.includes("abc123_peer@1.0.0")))
  })
})

test("a registry copy of the same name and version is not the source dependency", () => {
  withSources({}, root => {
    rmSync(join(root, "node_modules/.pnpm/git-dep@https+++codeload.github.com+o+git-dep+tar.gz+abc123"), { force: true, recursive: true })
    writePackage(join(root, "node_modules/.pnpm/git-dep@2.0.0/node_modules/git-dep"), "2.0.0")
    assert.ok(installProblems(root, SOURCES_LOCK, HOST).some(problem => /git-dep@https:.* is in the lockfile but not in the install/.test(problem)))
  })
})

test("a git+ssh dependency whose address holds an @ is read as that source, not as an alias", () => {
  const lock = `---
lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      private:
        specifier: git+ssh://git@example.com/o/private.git#abc
        version: git+ssh://git@example.com/o/private.git#abc

packages:

  private@git+ssh://git@example.com/o/private.git#abc:
    resolution: {commit: abc, repo: ssh://git@example.com/o/private.git, type: git}
    version: 3.0.0

snapshots:

  private@git+ssh://git@example.com/o/private.git#abc: {}
`
  const root = mkdtempSync(join(tmpdir(), "product-lock-ssh-"))
  try {
    writeFileSync(join(root, "pnpm-lock.yaml"), lock)
    mkdirSync(join(root, "node_modules/.pnpm"), { recursive: true })
    writeFileSync(join(root, "node_modules/.pnpm/lock.yaml"), lock)
    writePackage(join(root, "node_modules/private"), "3.0.0")
    writePackage(join(root, "node_modules/.pnpm/private@git+ssh+++git@example.com+o+private.git+abc/node_modules/private"), "3.0.0")
    assert.deepEqual(installProblems(root, lock, HOST), [])
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})

test("two source dependencies of one name and version, from different addresses, each match their own store folder", () => {
  // The tarball and git sources both carry version 1.0.0 here, as the real lock's two data-connectors-tools do.
  const sameVersion = SOURCES_LOCK.replace("    version: 2.0.0\n", "    version: 1.0.0\n")
  withSources({ git: "1.0.0", installedLock: sameVersion }, root => {
    assert.deepEqual(installProblems(root, sameVersion, HOST), [])
  })
})

test("os, cpu and libc lists are read without their YAML quotes", () => {
  const lock = `---
lockfileVersion: '9.0'

importers:

  .:
    optionalDependencies:
      native:
        specifier: ^1.0.0
        version: 1.0.0

packages:

  native@1.0.0:
    resolution: {integrity: sha512-n}
    os: ['!win32']
    cpu: ["x64"]

  quirky@1.0.0:
    resolution: {integrity: sha512-q}
    os: ['it''s', "plan9"]

snapshots:

  native@1.0.0: {}
`
  const { packages } = lockExpectations(lock)
  assert.deepEqual(packages.get("native@1.0.0")?.os, ["!win32"])
  assert.deepEqual(packages.get("native@1.0.0")?.cpu, ["x64"])
  assert.deepEqual(packages.get("quirky@1.0.0")?.os, ["it's", "plan9"])
  // On linux an optional package that excludes only win32 is expected, so its absence is reported;
  // on win32 it is not expected.
  const root = mkdtempSync(join(tmpdir(), "product-lock-quoted-"))
  try {
    writeFileSync(join(root, "pnpm-lock.yaml"), lock)
    assert.ok(installProblems(root, lock, { platform: "linux", arch: "x64", libc: "glibc" }).some(problem => /native is not installed/.test(problem)))
    assert.deepEqual(installProblems(root, lock, { platform: "win32", arch: "x64" }), [])
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})
