// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { checkPatchrightVersion, parseLock } from "./check-patchright-version.mjs"

const root = dirname(dirname(fileURLToPath(import.meta.url)))

function locks({ root: rootVersion = "1.63.0", nested, runtime = "1.63.0", runner = "1.63.0" } = {}) {
  const rootPackages = {
    [`patchright@${rootVersion}`]: {},
    [`patchright-core@${rootVersion}`]: {},
  }
  if (nested) {
    rootPackages[`patchright@${nested}`] = {}
  }
  const byPath = {
    "pnpm-lock.yaml": { packages: rootPackages },
    "pdpp-runtime/pnpm-lock.yaml": {
      packages: {
        [`patchright@${runtime}`]: {},
        [`patchright-core@${runtime}`]: {},
      },
    },
    "playwright-runner/pnpm-lock.yaml": {
      packages: { [`playwright-core@${runner}`]: {} },
    },
  }
  return path => byPath[path]
}

describe("checkPatchrightVersion", () => {
  it("passes when every lock resolves one version", () => {
    expect(checkPatchrightVersion(locks())).toBeNull()
  })

  it("fails when the desktop runtime resolves a different Patchright", () => {
    const error = checkPatchrightVersion(locks({ root: "1.64.1" }))
    expect(error).toContain("Found 1.64.1, 1.63.0")
    expect(error).toContain("pdpp-runtime/pnpm-lock.yaml: patchright@1.63.0")
  })

  it("fails on a nested second copy inside one lock", () => {
    const error = checkPatchrightVersion(locks({ nested: "1.64.1" }))
    expect(error).toContain("pnpm-lock.yaml: patchright@1.64.1")
  })

  it("fails when the desktop's bundled Playwright differs", () => {
    const error = checkPatchrightVersion(locks({ runner: "1.64.1" }))
    expect(error).toContain("playwright-runner/pnpm-lock.yaml: playwright-core@1.64.1")
  })

  it("fails when a lock has no entry to compare", () => {
    const read = locks()
    const error = checkPatchrightVersion(path =>
      path === "pdpp-runtime/pnpm-lock.yaml" ? { packages: {} } : read(path)
    )
    expect(error).toContain("pdpp-runtime/pnpm-lock.yaml has no patchright or patchright-core entry")
  })

  it("reads the project document of a two-document pnpm lock", () => {
    const lock = parseLock("lockfileVersion: '9.0'\n---\npackages:\n  patchright@1.63.0:\n    resolution: {}\n")
    expect(Object.keys(lock.packages)).toEqual(["patchright@1.63.0"])
  })

  it("passes on this repository's lock files", () => {
    expect(
      checkPatchrightVersion(path => parseLock(readFileSync(join(root, path), "utf8")))
    ).toBeNull()
  })
})
