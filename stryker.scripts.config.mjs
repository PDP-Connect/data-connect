// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Mutation configuration for the scripts cohort (scripts/, run by Vitest).
//
// This cohort exists because the release and supply-chain provenance machinery
// lives under `scripts/` and was reached by neither of the other two: the client
// cohort selects `src/` and the reference-implementation cohort selects paths
// under `reference-implementation/`. A test asserting on a script's source text
// rather than its behaviour therefore passed unchallenged for as long as it
// existed, because nothing ever mutated the script underneath it.
//
// Its root is the repository root, the same as the client cohort's. That is not
// a convenience: the `scripts/` tests resolve their fixtures from
// `process.cwd()` (`resolve(process.cwd(), ".github/workflows/npm-release.yml")`
// in npm-release-signer-workflow.test.ts, and the same shape in
// release-atomicity.test.ts), and several read repository-root paths outside
// `scripts/` altogether. A cohort rooted at `scripts/` would sandbox away the
// very files those tests read, failing the initial test run and making every
// mutant in the batch inconclusive.
//
// The configuration is a separate file rather than a flag on the client
// configuration because `jsonReporter.fileName` has to differ: the workflow
// reads each cohort's report from a cohort-named path, and two cohorts sharing
// a root would otherwise overwrite each other's observations.
//
// No duration, budget, mutant-count, or admission threshold appears here. Scope
// is whatever the revision touched.

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  // Name the runner plugin. Stryker's default `@stryker-mutator/*` glob only
  // looks beside `@stryker-mutator/core`, and under pnpm's strict layout the
  // Vitest runner is not there, so the glob loads no test runner.
  plugins: ["@stryker-mutator/vitest-runner"],
  testRunner: "vitest",
  // The `scripts/` tests run as part of the root Vitest project -- `test.include`
  // in vite.config.ts lists them explicitly -- so the native runner applies and
  // reports per-test identities, which is what `perTest` analysis needs.
  coverageAnalysis: "perTest",
  // `related: false` is required, not tuning. The runner defaults to Vitest's
  // related mode, which selects test files by following the import graph from
  // the mutated file. This cohort's tests deliberately do not import their
  // targets: npm-release-signer-workflow.test.ts reads
  // `scripts/verify-npm-provenance.ts` as source text through `readFileSync`,
  // and release-atomicity.test.ts reads its workflow the same way. There is no
  // import edge for related mode to follow, so it selects nothing, the dry run
  // reports "No tests were found", and Stryker exits before trying a single
  // mutant -- which is exactly how this cohort came to execute no trials.
  //
  // Selecting the whole root suite instead is affordable only because `perTest`
  // coverage then narrows each mutant to the tests that actually reached it.
  vitest: { related: false },

  // Populated from the pull request diff by the workflow; empty means this
  // revision touched no scripts production source.
  mutate: [],

  reporters: ["json", "html", "progress"],
  jsonReporter: { fileName: "reports/mutation/scripts/mutation.json" },
  htmlReporter: { fileName: "reports/mutation/scripts/mutation.html" },

  inPlace: false,

  // Fail closed on untested static module initialization. Several script files
  // are CLIs whose imports define option schemas and constants before tests
  // reach their exported pure helpers. Static mutants in that top-level code
  // have no reliable per-test owner and turned into timeout-heavy trials in
  // this cohort. Stryker marks them ignored rather than killed or survived;
  // the projection step already treats ignored/incomplete evidence separately
  // and does not turn it into a pass.
  ignoreStatic: true,

  // Matches the client cohort's exclusions: the sandbox is a copy of the working
  // tree, and nothing here is read by a `scripts/` test. The last three entries
  // are the same developer-machine EISDIR workaround the client configuration
  // documents -- those directories hold local tooling whose entries can be
  // symlinks to directories, and they do not exist on CI.
  //
  // The reference implementation is excluded except for files the scripts tests
  // read directly: its root package manifest, this cohort's Stryker configuration,
  // and its `test/` tree. `vendored-connector-tools.test.mjs` reads the package manifest
  // to compare the pinned connector dependency across workspaces; the Stryker dry
  // run executes that test when the scripts cohort selects no narrower test set.
  // `reference-runner-config.test.ts` imports the Stryker configuration and scans
  // the test tree for reads of ignored directories. Excluding the whole directory
  // made its import fail and rejected the baseline on PR #141. The `/**` form
  // matters: Stryker re-includes a negated path's parent directories, and only a
  // rule that also matches the children keeps the rest of the tree out.
  //
  // The two connector-dependency-loader files are the next exception.
  // `scripts/ensure-reference-stack.test.js` copies both into its fixture root
  // (`fixtureRoot()`), and `scripts/ensure-reference-stack.js` lists them as
  // required staged paths. A revision whose scripts selection is empty runs the
  // whole root suite -- `related: false`, and no `--testFiles` -- and that test
  // failed with ENOENT on `lstat` of the loader in the sandbox, which rejected
  // the baseline of PR #494 and made every mutant in the batch inconclusive.
  //
  // The vendored package manifests are another exception. The release scripts read
  // the `package.json` of every lockstep package `.releaserc.yaml` publishes,
  // and some of those roots are under `reference-implementation/vendor/`.
  //
  // Include the changed-file classifier the reference workflow runs
  // from a relative path (`node reference-implementation/scripts/run-tests-impact-paths.ts`).
  // `scripts/reference-classifier.test.ts` executes that workflow step in the
  // sandbox working directory. With the script excluded the step failed to start,
  // fell back to "reference_impacting=true", and the baseline rejected every run
  // whose selection included that test. The script imports only Node built-ins.
  // Also include the artifact receipt module that release-checkout-history.test.ts
  // imports for its fixed baseline commit. It depends only on Node built-ins.
  //
  // And the desktop token inputs. `src-tauri/desktop-ui-tokens.test.ts` (a root
  // suite test, so it runs whenever the selection is empty) imports
  // `buildDesktopUiTokensCss` from the hosted token generator, which reads the
  // console's two token sheets (already in the sandbox) and the brand's approval
  // type sheet; the test also reads the brand-react component sheet. Without them
  // its import failed and rejected the baseline of PR #1438, whose only changed
  // script has no test of its own. The generator imports only Node built-ins.
  ignorePatterns: [
    "reference-implementation/**",
    "!reference-implementation/stryker.config.mjs",
    "!reference-implementation/package.json",
    "!reference-implementation/test/**",
    "!reference-implementation/connector-dependency-loader.mjs",
    "!reference-implementation/connector-dependency-loader-bootstrap.mjs",
    "!reference-implementation/vendor/*/package.json",
    "!reference-implementation/scripts/run-tests-impact-paths.ts",
    "!reference-implementation/vendor/mcp-server/scripts/artifact-receipt.ts",
    "!reference-implementation/scripts/generate-hosted-ui-tokens.ts",
    "!reference-implementation/vendor/brand/styles/tokens/approval-type.css",
    "!reference-implementation/vendor/brand-react/src/components.css",
    "src-tauri/target",
    "packages/*/dist",
    "reports",
    "dist",
    ".agents",
    ".cursor",
    ".claude",
  ],

  checkers: [],

  tempDirName: ".stryker-tmp/scripts",
}
