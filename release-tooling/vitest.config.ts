// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { defineConfig } from "vitest/config"

// Run from the repository root (`npm run test:release-tooling`): the tests read
// `.releaserc.yaml` and `.github/workflows/npm-release.yml` relative to it.
export default defineConfig({
  test: {
    environment: "node",
    include: ["release-tooling/*.test.ts"],
  },
})
