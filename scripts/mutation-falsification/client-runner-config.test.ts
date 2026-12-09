// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest"

describe("client mutation runner configuration", () => {
  it("uses the stock Vitest runner on the root project with per-test coverage", async () => {
    const strykerConfigPath = "../../stryker.config.mjs"
    const { default: strykerConfig } = await import(strykerConfigPath)

    expect(strykerConfig.testRunner).toBe("vitest")
    // Naming the stock runner is not a custom one: pnpm's strict layout leaves
    // Stryker's default `@stryker-mutator/*` glob no runner to load.
    expect(strykerConfig.plugins).toEqual(["@stryker-mutator/vitest-runner"])
    expect(strykerConfig.coverageAnalysis).toBe("perTest")
    // No `vitest` options: the runner reads the root vite.config.ts (the
    // project `npm test` runs) and Vitest's default related-test selection.
    expect(strykerConfig.vitest).toBeUndefined()
  })
})
