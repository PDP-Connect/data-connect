// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { loadAll } from "js-yaml"
import { describe, expect, it } from "vitest"

const require = createRequire(import.meta.url)
const installerCorePath =
  require.resolve("@opendatalabs/data-connectors-tools/installer-core")
const { readTarGzEntries } = await import(
  pathToFileURL(join(dirname(installerCorePath), "tar-stream.mjs")).href
)

const npmPackage = JSON.parse(readFileSync("package.json", "utf8"))
// pnpm writes two YAML documents (the pinned pnpm, then the project); the
// project is last. `lockPackage(prefix)` returns the one `packages` entry whose
// key starts with `prefix`, as `{ key, resolution }`.
const pnpmLock = loadAll(readFileSync("pnpm-lock.yaml", "utf8")).at(-1)
function lockPackage(prefix) {
  const keys = Object.keys(pnpmLock.packages).filter(key => key.startsWith(prefix))
  expect(keys).toHaveLength(1)
  return { key: keys[0], resolution: pnpmLock.packages[keys[0]].resolution }
}

// This is the reviewed data-connectors main commit containing the duplicate
// normalized-member guard. Keep the ancestry check local and deterministic;
// acceptance must not turn into a live git or network lookup.
const DATA_CONNECTORS_MAIN_ANCESTOR = "708a6cc17d6821fad222a652084f2bc270c40052"

function archiveMembers(root, name, members) {
  const raw = join(root, `${name}.tar`)
  members.forEach(({ path, bytes }, index) => {
    const input = join(root, `${name}-input-${index}`)
    mkdirSync(dirname(join(input, path)), { recursive: true })
    writeFileSync(join(input, path), bytes)
    execFileSync("tar", [index === 0 ? "-cf" : "-rf", raw, "-C", input, path])
  })
  return execFileSync("gzip", ["-c", raw])
}

async function temporary(run) {
  const root = mkdtempSync(join(tmpdir(), "dc-connector-tools-"))
  try {
    return await run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe("vendored connector tools archive", () => {
  it("installs the current installer core from its packed data-connectors-main commit without git or network", () => {
    const dependency = "@opendatalabs/data-connectors-tools"
    const packageSpec = npmPackage.devDependencies[dependency]
    const packageCommit = packageSpec.match(/-([0-9a-f]{40})\.tgz$/)?.[1]
    const { key, resolution } = lockPackage(
      `${dependency}@file:vendor/data-connectors-tools-`
    )

    expect(installerCorePath).toContain(
      join("node_modules", "@opendatalabs", "data-connectors-tools")
    )
    expect(packageCommit).toBe(DATA_CONNECTORS_MAIN_ANCESTOR)
    expect(key.match(/-([0-9a-f]{40})\.tgz$/)?.[1]).toBe(DATA_CONNECTORS_MAIN_ANCESTOR)
    expect(resolution.tarball).toBe(packageSpec)
    expect(resolution.gitHosted).toBeUndefined()
    expect(resolution.integrity).toBe(
      "sha512-0J0LBwzLI3FcT/7bP1zwgzRnz5c41aVTEQEE9dhf5/EjP+DMx+gPb3GGDT9faO4MvjWQe0xc8rLSWEzeOi2gCQ=="
    )
  })

  it("keeps one current-core pin across the root, reference implementation and collector packages", () => {
    const dependency = "@opendatalabs/data-connectors-tools"
    const read = path => JSON.parse(readFileSync(path, "utf8"))
    const specs = [
      npmPackage.devDependencies[dependency],
      read("reference-implementation/package.json").dependencies?.[dependency] ??
        read("reference-implementation/package.json").devDependencies?.[dependency],
      read("packages/local-collector/package.json").dependencies?.[dependency] ??
        read("packages/local-collector/package.json").devDependencies?.[dependency],
    ]
    // Each package names the same vendored file relative to its own folder.
    const files = specs.map((spec, index) =>
      join(["", "reference-implementation", "packages/local-collector"][index], spec.replace(/^file:/, ""))
    )
    for (const file of files) {
      expect(file).toBe(`vendor/data-connectors-tools-${DATA_CONNECTORS_MAIN_ANCESTOR}.tgz`)
    }
  })

  it("refuses two differing collection-profile.mjs archive members through the resolved reader", async () => {
    await temporary(async root => {
      const archive = archiveMembers(root, "duplicate-entrypoint", [
        {
          path: "collection-profile.mjs",
          bytes: Buffer.from("export const value = 1\n"),
        },
        {
          path: "collection-profile.mjs",
          bytes: Buffer.from("export const value = 2\n"),
        },
      ])

      await expect(
        readTarGzEntries(archive, { maxUnpackedBytes: 1024 })
      ).rejects.toThrow("duplicate member destination")
    })
  })

  it("refuses x and ./x aliases through the resolved reader", async () => {
    await temporary(async root => {
      const archive = archiveMembers(root, "duplicate-alias", [
        { path: "x", bytes: Buffer.from("first") },
        { path: "./x", bytes: Buffer.from("second") },
      ])

      await expect(
        readTarGzEntries(archive, { maxUnpackedBytes: 1024 })
      ).rejects.toThrow("duplicate member destination")
    })
  })
})
