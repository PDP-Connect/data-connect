// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (path: string) => readFileSync(join(root, path), "utf8")

// The two console Dockerfiles build from apps/console alone, so they cannot
// read the root package.json. Their own PNPM_VERSION argument must stay equal
// to the root pin, or the standalone image installs with a different pnpm than
// CI and the desktop build.
describe("standalone console Dockerfiles pin the repository's pnpm", () => {
  const pinned = /^pnpm@(\d+\.\d+\.\d+)$/.exec(
    JSON.parse(read("package.json")).packageManager ?? ""
  )?.[1]

  it("has an exact pnpm pin in package.json", () => {
    expect(pinned).toBeDefined()
  })

  for (const dockerfile of ["apps/console/Dockerfile", "apps/console/Dockerfile.dev"]) {
    it(`${dockerfile} installs that version`, () => {
      expect(/^ARG PNPM_VERSION=(\S+)$/m.exec(read(dockerfile))?.[1]).toBe(pinned)
    })
  }
})
