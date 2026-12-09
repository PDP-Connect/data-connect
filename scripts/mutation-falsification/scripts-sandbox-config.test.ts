// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What the scripts cohort's Stryker sandbox contains.
//
// The scripts cohort runs from the repository root and copies the working tree
// into its sandbox, minus `ignorePatterns`. A revision that touches a test in
// `scripts/mutation-falsification/` selects it for that cohort's baseline, so
// the sandbox has to hold whatever such a test reads. On PR #141 the reference
// implementation was excluded whole, `reference-runner-config.test.ts` could
// not import `reference-implementation/stryker.config.mjs`, and the baseline was
// rejected.
//
// The file list comes from Stryker's own project reader, so this checks the
// rule semantics Stryker applies rather than a restatement of them. The reader
// is internal to @stryker-mutator/core; if an upgrade moves it, this import
// fails loudly rather than passing.

import { readdir } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import { lockstepPackages } from "../lockstep-packages.ts"

async function scriptsSandboxInputs(): Promise<string[]> {
  // The package entry initialises modules the reader depends on; importing the
  // reader alone hits an initialisation-order error.
  await import("@stryker-mutator/core")
  const readerPath = resolve(
    "node_modules/@stryker-mutator/core/dist/src/fs/project-reader.js"
  )
  const { ProjectReader } = await import(pathToFileURL(readerPath).href)
  const configPath = "../../stryker.scripts.config.mjs"
  const { default: config } = await import(configPath)
  const quiet = { debug() {}, info() {}, warn() {} }
  const reader = new ProjectReader({ readdir }, quiet, {
    mutate: [],
    tempDirName: ".stryker-tmp",
    ignorePatterns: config.ignorePatterns,
    incremental: false,
    incrementalFile: "reports/stryker-incremental.json",
    force: false,
    htmlReporter: { fileName: "reports/mutation/mutation.html" },
    jsonReporter: { fileName: "reports/mutation/mutation.json" },
  })
  const root = process.cwd()
  const files: string[] = await reader.resolveInputFileNames()
  return files.map(file => file.slice(root.length + 1))
}

describe("scripts cohort sandbox", () => {
  // The two loader files `scripts/ensure-reference-stack.test.js` copies into
  // its fixture root. A revision whose scripts selection is empty runs that test
  // in this sandbox, and without them it fails with ENOENT (PR #494).
  const LOADER_FILES = [
    "reference-implementation/connector-dependency-loader.mjs",
    "reference-implementation/connector-dependency-loader-bootstrap.mjs",
  ]

  // The changed-file classifier that `scripts/reference-classifier.test.ts` runs
  // through the reference workflow's `classify` step, by relative path.
  const CLASSIFIER = "reference-implementation/scripts/run-tests-impact-paths.ts"

  // The release checkout test imports the receipt's fixed provenance baseline.
  const ARTIFACT_RECEIPT = "reference-implementation/vendor/mcp-server/scripts/artifact-receipt.ts"

  // The desktop token test imports the hosted token generator, which reads the
  // brand's approval type sheet; the test also reads the brand-react component sheet.
  const DESKTOP_TOKEN_INPUTS = [
    "reference-implementation/scripts/generate-hosted-ui-tokens.ts",
    "reference-implementation/vendor/brand/styles/tokens/approval-type.css",
    "reference-implementation/vendor/brand-react/src/components.css",
  ]

  // The release scripts read each lockstep package's manifest.
  const VENDORED_MANIFEST =
    /^reference-implementation\/vendor\/[^/]+\/package\.json$/
  const lockstepManifests = lockstepPackages()
    .map(({ root }) => `${root}/package.json`)
    .filter(manifest => manifest.startsWith("reference-implementation/"))

  it("holds only the reference files the scripts tests use", async () => {
    const reference = (await scriptsSandboxInputs()).filter(file =>
      file.startsWith("reference-implementation/")
    )
    expect(reference).toContain("reference-implementation/stryker.config.mjs")
    expect(reference).toContain("reference-implementation/package.json")
    expect(
      reference.some(file => file.startsWith("reference-implementation/test/"))
    ).toBe(true)
    for (const loader of LOADER_FILES) {
      expect(reference).toContain(loader)
    }
    expect(reference).toContain(CLASSIFIER)
    expect(reference).toContain(ARTIFACT_RECEIPT)
    for (const input of DESKTOP_TOKEN_INPUTS) {
      expect(reference).toContain(input)
    }
    expect(lockstepManifests.length).toBeGreaterThan(0)
    for (const manifest of lockstepManifests) {
      expect(reference).toContain(manifest)
    }
    const outside = reference.filter(
      file =>
        file !== "reference-implementation/stryker.config.mjs" &&
        file !== "reference-implementation/package.json" &&
        !LOADER_FILES.includes(file) &&
        file !== CLASSIFIER &&
        file !== ARTIFACT_RECEIPT &&
        !DESKTOP_TOKEN_INPUTS.includes(file) &&
        !VENDORED_MANIFEST.test(file) &&
        !file.startsWith("reference-implementation/test/")
    )
    expect(outside).toEqual([])
  })
})
